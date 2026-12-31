/**
 * A deploy mid-session on the dev server (design/coding-delegation.md →
 * Sandbox, restarts and deploys): the worker shuts down while a plan or an
 * execute session runs, and a second worker takes over the queue. The runs'
 * real activities work against the file's database and real git trees. The
 * containers outlive the worker, as on a Docker daemon, and a process attaches
 * only to its own. The CLI is a fake whose session runs until its signal aborts.
 *
 * Pins: the task fails `run_terminated`, once; its container is removed and its
 * tree kept; its lane goes on to the next job; no second session starts; and the
 * failure the SDK gives an activity a shutdown stopped.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import type { SandboxClient, SandboxSession } from "../../sandbox/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import {
  buildCodingTaskPlanApprovedEvent,
  buildCodingTaskPresubmitRefusedEvent,
  buildCodingTaskStartEvent,
} from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { laneStateQuery } from "../../temporal/flow/messages.js";
import type { FlowEvent } from "../../temporal/flow/types.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import {
  type FlowHarness,
  recordHistory,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  codingAuthSecrets,
  fakeExecHandle,
  idlePresubmitDeps,
} from "../../test/coding-fixtures.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import type { BackendCallContext, CodingBackend, CodingEvent } from "./backend.js";
import { GITHUB_REQUEST_TIMEOUT_MS } from "./github-budgets.js";
import { NULL_EXECUTE_STREAM, NULL_PLAN_STREAM } from "./progress-stream.js";
import { DrizzleCodingStore } from "./store/index.js";
import { createCodingTaskActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";

const execFileP = promisify(execFile);

const ROOT = mkdtempSync(join(tmpdir(), "cogmo-int-shutdown-"));
const REPO_PATH = join(ROOT, "repo");
const LIMITS = { cpus: 1, memory_bytes: 1 << 30, pids: 64 };

const store = new DrizzleCodingStore();
const sandboxStore = new DrizzleSandboxStore();
const owedEvents = new DrizzleOwedEventStore();

let pg: ReturnType<typeof postgres>;
let runInTx: Transactor;
/** The running worker's; undefined while one replaces another. */
let flow: FlowHarness | undefined;

/** The daemon's containers, by Docker id: they outlive the process that started them. */
const daemon = new Map<string, { instanceId: string; session: SandboxSession }>();
/** The task's containers still up when its worktree's teardown started, by task. */
const liveAtTeardown = new Map<string, string[]>();
/** The CLI sessions started, in order. */
const sessions: Array<{ taskId: string; mode: "plan" | "execute" | "fix" }> = [];
/** Tasks whose plan session completes; every other session runs until its signal aborts. */
const plansComplete = new Set<string>();
/** Each task's failure notices on its progress stream. */
const notices = new Map<string, string[]>();

/** The Docker ids of the task's containers on the daemon. */
function containersOf(taskId: string): string[] {
  return [...daemon].filter(([, c]) => c.session.state.taskId === taskId).map(([id]) => id);
}

/** One process's client: it attaches only to the containers it started. */
function sandboxOf(instanceId: string): SandboxClient {
  const client = mock<SandboxClient>();
  client.ensureImagePresent.mockResolvedValue(undefined);
  client.create.mockImplementation(async (spec) => {
    const tree = expectDefined(spec.worktree, "the session's worktree").hostPath;
    const dockerId = randomUUID();
    const row = await runInTx((tx) =>
      sandboxStore.insertContainer(tx, {
        dockerId,
        parentId: null,
        rootTaskId: spec.taskId,
        depth: 0,
        image: spec.image,
        runtime: "runc",
        labels: {},
        resourceLimits: spec.resourceLimits,
        ttlExpiresAt: spec.expiresAt,
        instanceId,
      }),
    );
    const session: SandboxSession = {
      state: { taskId: spec.taskId, containerRowId: row.id, dockerId },
      exec: () => Promise.reject(new Error("no coding run calls exec")),
      // The teardown's git, on the host's own copy of the tree.
      execStreaming: async ([command, ...args]) => {
        const { stdout } = await execFileP(expectDefined(command, "the command"), args, {
          cwd: tree,
        });
        return fakeExecHandle({ stdout });
      },
    };
    daemon.set(dockerId, { instanceId, session });
    return session;
  });
  client.tryResumeByTaskId.mockImplementation(async (taskId) => {
    const own = containersOf(taskId)
      .map((id) => daemon.get(id))
      .find((container) => container?.instanceId === instanceId);
    return own?.session ?? null;
  });
  client.deleteByTaskId.mockImplementation(async (taskId) => {
    for (const id of containersOf(taskId)) daemon.delete(id);
  });
  return client;
}

async function* cliSession(
  mode: "plan" | "execute" | "fix",
  { task, signal }: BackendCallContext,
): AsyncGenerator<CodingEvent> {
  sessions.push({ taskId: task.id, mode });
  yield { kind: "session_started", sessionId: `session-${task.id}` };
  if (mode === "plan" && plansComplete.has(task.id)) {
    yield { kind: "plan_ready", plan: "1. step" };
    yield { kind: "complete", exitCode: 0, isError: false };
    return;
  }
  const running = expectDefined(signal, "the session's signal");
  if (!running.aborted) {
    await new Promise((resolve) => running.addEventListener("abort", resolve, { once: true }));
  }
  yield { kind: "aborted" };
}

const backend: CodingBackend = {
  plan: (ctx) => cliSession("plan", ctx),
  execute: (ctx) => cliSession("execute", ctx),
  fix: (ctx) => cliSession("fix", ctx),
};

/** A cogmo process's worker: its own sandbox instance on the shared daemon and database. */
async function startProcess(): Promise<FlowHarness> {
  const instance = await runInTx((tx) =>
    insertSandboxInstance(tx, { host: "test", pid: process.pid }),
  );
  const fail = (taskId: string) => async (reason: string) => {
    notices.set(taskId, [...(notices.get(taskId) ?? []), reason]);
  };
  const activities = createCodingTaskActivities({
    runInTx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    planStream: (taskId) => ({ ...NULL_PLAN_STREAM, fail: fail(taskId) }),
    executeStream: (taskId) => ({ ...NULL_EXECUTE_STREAM, fail: fail(taskId) }),
    sandbox: sandboxOf(instance.id),
    backend,
    secretsStore: codingAuthSecrets(),
    devbaseImage: "devbase",
    defaultResourceLimits: LIMITS,
    taskTtlMs: 60_000,
    worktreesDir: join(ROOT, "worktrees"),
    askpassBaseDir: join(ROOT, "askpass"),
    presubmit: idlePresubmitDeps(),
    octokitFactory: () => {
      throw new Error("no plan or execute run reaches GitHub");
    },
    githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
  });
  return startFlowHarness(codingTaskFunctions(), FLOW_CAPS, {
    activities: {
      ...activities,
      teardownTaskWorktree: (args: { taskId: string }) => {
        liveAtTeardown.set(args.taskId, containersOf(args.taskId));
        return activities.teardownTaskWorktree(args);
      },
    },
  });
}

function running(): FlowHarness {
  return expectDefined(flow, "the running worker");
}

beforeAll(async () => {
  await execFileP("git", ["init", "--quiet", "--initial-branch=main", REPO_PATH]);
  const identity = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
  const commit = ["commit", "--quiet", "--allow-empty", "--message=base"];
  await execFileP("git", ["-C", REPO_PATH, ...identity, "-c", "commit.gpgsign=false", ...commit]);
  pg = postgres(fileDatabaseUrl(), { max: 4 });
  runInTx = transactor(drizzle(pg, { schema }));
  flow = await startProcess();
}, 60_000);

afterAll(async () => {
  await flow?.close();
  await pg?.end();
  rmSync(ROOT, { recursive: true, force: true });
});

async function queuedTask(): Promise<string> {
  return runInTx(async (tx) => {
    const repo = await store
      .insertRepo(tx, {
        name: `shutdown-${randomUUID()}`,
        localPath: REPO_PATH,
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
      triggerSource: "user",
      backend: "claude",
    });
    return task.id;
  });
}

async function taskRow(taskId: string) {
  return expectDefined(await runInTx((tx) => store.getTask(tx, taskId)), "the task");
}

async function emit(event: FlowEvent): Promise<void> {
  (await running().dispatcher.emit([event]))._unsafeUnwrap();
}

function sessionsOf(taskId: string): string[] {
  return sessions.filter((s) => s.taskId === taskId).map((s) => s.mode);
}

/** The run's result, once its lane has started it. */
async function resultOf(workflowId: string): Promise<unknown> {
  const handle = running().temporal.client.workflow.getHandle(workflowId);
  await until(async () => {
    try {
      await handle.describe();
      return true;
    } catch {
      return false;
    }
  }, 30_000);
  return handle.result();
}

/** Resolves once `next` waits in the lane behind `current`. */
async function queuedBehind(laneId: string, current: string, next: string): Promise<void> {
  const lane = running().temporal.client.workflow.getHandle(laneId);
  await until(async () => {
    const state = await lane.query(laneStateQuery);
    return state.running.includes(current) && state.queued.includes(next);
  }, 15_000);
}

/** Stops the worker as `serve` does, then starts the next process's on the same queue. */
async function deploy(betweenProcesses: () => Promise<void>): Promise<void> {
  const stopping = running();
  flow = undefined;
  await stopping.close();
  await betweenProcesses();
  flow = await startProcess();
}

/** How each of the run's `activity` calls settled, in order: `completed`, or its failure's type. */
async function settlements(workflowId: string, activity: string): Promise<unknown[]> {
  const { events } = await running().temporal.client.workflow.getHandle(workflowId).fetchHistory();
  const scheduled = new Set(
    (events ?? [])
      .filter((e) => e.activityTaskScheduledEventAttributes?.activityType?.name === activity)
      .map((e) => String(e.eventId)),
  );
  return (events ?? []).flatMap((e) => {
    const completed = e.activityTaskCompletedEventAttributes;
    if (completed != null && scheduled.has(String(completed.scheduledEventId))) {
      return ["completed"];
    }
    const failed = e.activityTaskFailedEventAttributes;
    if (failed != null && scheduled.has(String(failed.scheduledEventId))) {
      return [failed.failure?.applicationFailureInfo?.type];
    }
    return [];
  });
}

/**
 * The task failed as a lost run, recorded and announced to its stream once,
 * and only its tree is left. The session's container is gone before the
 * teardown starts, which removes the task's containers itself.
 */
async function expectTerminated(run: string, taskId: string, activity: string): Promise<void> {
  const row = await taskRow(taskId);
  expect(row).toMatchObject({
    status: "failed",
    failureReason: "run_terminated",
    failureDetail: `${activity} was lost before it reported`,
  });
  const due = await runInTx((tx) => owedEvents.listDue(tx, { afterId: null, limit: 1000 }));
  const announced = due.flatMap((d) =>
    d.kind === "parsed" && d.row.eventId === `task-failed-${taskId}` ? [d.row.event.data] : [],
  );
  expect(announced).toEqual([{ taskId, reason: "run_terminated" }]);
  expect(await settlements(run, activity)).toEqual(["WorkerShutdown"]);
  expect(await settlements(run, "recordRunFailure")).toEqual(["completed"]);
  expect(notices.get(taskId)).toHaveLength(1);
  expect(liveAtTeardown.get(taskId)).toEqual([]);
  expect(containersOf(taskId)).toEqual([]);
  expect(existsSync(treeOf(row))).toBe(true);
}

function treeOf(row: Awaited<ReturnType<typeof taskRow>>): string {
  const assignment = expectDefined(row.worktreeAssignment, "the task's worktree");
  if (assignment.type !== "host-path") throw new Error(`unexpected ${assignment.type} worktree`);
  return assignment.worktreePath;
}

describe("a worker shutdown mid-session", { timeout: 120_000 }, () => {
  it("fails a planning task run_terminated on the next worker, and frees its lane", async () => {
    const taskId = await queuedTask();
    const start = buildCodingTaskStartEvent({ taskId });
    const next = { ...start, id: `${start.id}-next` };
    const run = `coding-task-start:${start.id}`;
    const nextRun = `coding-task-start:${next.id}`;
    await emit(start);
    await until(() => sessionsOf(taskId).length === 1, 30_000);
    await emit(next);
    await queuedBehind(`lane:coding-task-start:${taskId}`, run, nextRun);

    await deploy(async () => {
      const row = await taskRow(taskId);
      expect(row.status).toBe("planning");
      expect(containersOf(taskId)).toHaveLength(1);
      expect(existsSync(treeOf(row))).toBe(true);
    });

    expect(await resultOf(run)).toBe("failed");
    expect(await resultOf(nextRun)).toBe("skipped");
    await expectTerminated(run, taskId, "runPlanSession");
    expect(sessionsOf(taskId)).toEqual(["plan"]);
    await recordHistory(running(), "coding-task-start-shutdown", run, null);
  });

  it("fails an executing task run_terminated on the next worker, and frees its lane", async () => {
    const taskId = await queuedTask();
    plansComplete.add(taskId);
    const start = buildCodingTaskStartEvent({ taskId });
    await emit(start);
    expect(await resultOf(`coding-task-start:${start.id}`)).toBe("awaiting_approval");
    const approvedAt = new Date();
    const approval = await runInTx((tx) => store.approvePlanIfPending(tx, taskId, approvedAt));
    expect(approval.kind).toBe("approved");
    const approved = buildCodingTaskPlanApprovedEvent({
      taskId,
      approvedAt: approvedAt.toISOString(),
    });
    // A fix pass shares the execute lane.
    const next = buildCodingTaskPresubmitRefusedEvent({ taskId, fixPass: 1 });
    const run = `coding-task-execute:${approved.id}`;
    const nextRun = `coding-task-execute-fix:${next.id}`;
    await emit(approved);
    await until(() => sessionsOf(taskId).length === 2, 30_000);
    await emit(next);
    await queuedBehind(`lane:coding-task-execute:${taskId}`, run, nextRun);

    await deploy(async () => {
      const row = await taskRow(taskId);
      expect(row.status).toBe("executing");
      expect(containersOf(taskId)).toHaveLength(1);
      expect(existsSync(treeOf(row))).toBe(true);
    });

    expect(await resultOf(run)).toBe("failed");
    expect(await resultOf(nextRun)).toBe("skipped");
    await expectTerminated(run, taskId, "runExecuteSession");
    expect(sessionsOf(taskId)).toEqual(["plan", "execute"]);
    await recordHistory(running(), "coding-task-execute-shutdown", run, null);
  });
});
