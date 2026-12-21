import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import {
  type ExecStreamingHandle,
  type LocalDockerSessionState,
  LocalDockerSessionStateSchema,
  type SandboxClient,
  type SandboxSession,
} from "../../sandbox/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { codingAuthSecrets, fakeExecHandle, parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { makeStepRun, makeStepSendEvent } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { CodingBackend, CodingEvent } from "./backend.js";
import { type CodingOrchestratorDeps, runCodingExecute } from "./orchestrator.js";
import { type ExecuteStreamHandle, NULL_EXECUTE_STREAM } from "./progress-stream.js";
import { type CodingRepoRow, type CodingTaskRow, DrizzleCodingStore } from "./store/index.js";

const execFileP = promisify(execFile);

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleCodingStore;
let sandboxStore: DrizzleSandboxStore;
let instanceId: string;
let baseDir: string;
let repoPath: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleCodingStore();
  sandboxStore = new DrizzleSandboxStore();

  baseDir = mkdtempSync(join(tmpdir(), "cogmo-orch-test-"));
  repoPath = join(baseDir, "repo");
  await execFileP("git", ["init", "--initial-branch=main", repoPath]);
  await execFileP("git", ["-C", repoPath, "config", "user.email", "t@t"]);
  await execFileP("git", ["-C", repoPath, "config", "user.name", "t"]);
  await execFileP("git", ["-C", repoPath, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(repoPath, "README.md"), "x");
  await execFileP("git", ["-C", repoPath, "add", "."]);
  await execFileP("git", ["-C", repoPath, "commit", "-m", "init"]);
});

beforeEach(async () => {
  // Fresh cogmo_instances row per test so the FK from containers.instance_id
  // is satisfied when the fake sandbox inserts containers rows.
  instanceId = (await tx((trx) => sandboxStore.insertInstance(trx, { host: "test", pid: 1 }))).id;
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  rmSync(baseDir, { recursive: true, force: true });
  await close();
});

const stepRun = makeStepRun();

const RESOURCE_LIMITS = { cpus: 0.5, memory_bytes: 256 * 1024 * 1024, pids: 64 };

async function seedRepo(name = "cogmo"): Promise<CodingRepoRow> {
  return tx((trx) =>
    store
      .insertRepo(trx, {
        name,
        localPath: repoPath,
        defaultBranch: "main",
        remoteUrl: "git@github.com:user/cogmo.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        taskTokenBudget: 100_000,
        taskWallTimeSeconds: 600,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
}

async function seedTask(repo: CodingRepoRow): Promise<CodingTaskRow> {
  return tx((trx) =>
    store.insertTask(trx, {
      repoId: repo.id,
      goal: "do a thing",
      triggerSource: "user",
      backend: "claude",
    }),
  );
}

interface FakeContainerOpts {
  exec?: ExecStreamingHandle;
}

interface FakeSandboxResult {
  sandbox: SandboxClient<LocalDockerSessionState>;
  createCalls: {
    taskId: string;
    image: string;
    worktreePath: string | undefined;
    env: Readonly<Record<string, string>> | undefined;
  }[];
  stopCalls: string[];
  /** When non-null, `tryResumeByTaskId` returns a session derived from this state. */
  setExistingSession: (state: LocalDockerSessionState | null) => void;
}

function fakeSandbox(opts: FakeContainerOpts = {}): FakeSandboxResult {
  const createCalls: FakeSandboxResult["createCalls"] = [];
  const stopCalls: string[] = [];

  let lastSessionState: LocalDockerSessionState | null = null;
  let existingSessionState: LocalDockerSessionState | null = null;

  function makeSession(state: LocalDockerSessionState): SandboxSession<LocalDockerSessionState> {
    return {
      state,
      execStreaming: vi.fn(async () => opts.exec ?? noopExec()),
      exec: vi.fn(async () => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
        wallTimeSeconds: 0,
        truncated: false,
      })),
    };
  }

  const sandbox: SandboxClient<LocalDockerSessionState> = {
    backendId: "fake",
    capabilities: {
      siblingContainers: "host-proxy",
      hostBindMount: true,
      customImage: true,
      volumes: "docker",
      workingTreeTransport: "bind-mount",
      depsCacheSharing: "shared-volume",
      noNetworkSessions: true,
    },
    healthCheck: async () => ({ ok: true, runtime: "runc" }),
    reconcileCrashedInstances: async () => ({ orphansReaped: 0 }),
    ensureImagePresent: vi.fn(async () => {}),
    create: vi.fn(async (spec) => {
      createCalls.push({
        taskId: spec.taskId,
        image: spec.image,
        worktreePath: spec.worktree?.hostPath,
        env: spec.env,
      });
      // Insert a real `containers` row so coding_tasks.container_id FK is
      // satisfied. Uses the per-test instanceId seeded in beforeEach.
      const row = await tx((trx) =>
        sandboxStore.insertContainer(trx, {
          dockerId: `docker-${Math.random().toString(36).slice(2)}`,
          parentId: null,
          rootTaskId: spec.taskId,
          depth: 0,
          image: spec.image,
          runtime: "runc",
          labels: {
            "cogmo.managed": "true",
            "cogmo.instance": instanceId,
            "cogmo.root_task": spec.taskId,
            "cogmo.parent": "",
            "cogmo.depth": "0",
          },
          resourceLimits: spec.resourceLimits,
          ttlExpiresAt: spec.expiresAt,
          instanceId,
        }),
      );
      lastSessionState = {
        type: "local-docker",
        taskId: spec.taskId,
        containerRowId: row.id,
        dockerId: row.dockerId,
      };
      return makeSession(lastSessionState);
    }),
    resume: vi.fn(async (state) => makeSession(state)),
    tryResumeByTaskId: vi.fn(async (_taskId) => {
      if (existingSessionState) return makeSession(existingSessionState);
      return null;
    }),
    delete: vi.fn(async () => {}),
    deleteByTaskId: vi.fn(async (taskId) => {
      stopCalls.push(taskId);
    }),
    serializeState: (state) => LocalDockerSessionStateSchema.parse(state),
    deserializeState: (payload) => LocalDockerSessionStateSchema.parse(payload),
    shutdown: async () => {},
  };

  return {
    sandbox,
    createCalls,
    stopCalls,
    setExistingSession: (state) => {
      existingSessionState = state;
    },
  };
}

/** Exits 0 with empty output; teardown's salvage drains both streams. */
function noopExec(): ExecStreamingHandle {
  return fakeExecHandle({});
}

function executeBackendYielding(events: CodingEvent[]): CodingBackend {
  return {
    fix: () => throwingPlan("fix not exercised by this test"),
    plan: () => throwingPlan("plan not exercised by this test — use backendYielding"),
    execute: async function* () {
      for (const ev of events) yield ev;
    },
  };
}

// AsyncIterable whose first `next()` throws — used as a stub in tests that
// only exercise `execute`. A generator function (`async function*`) would
// trip biome's `useYield` rule because it has no `yield`, so we hand-roll
// the iterator instead.
function throwingPlan(message: string): AsyncIterable<CodingEvent> {
  return {
    [Symbol.asyncIterator]: () => ({
      async next(): Promise<IteratorResult<CodingEvent>> {
        throw new Error(message);
      },
    }),
  };
}

function makeDeps(
  overrides: Partial<CodingOrchestratorDeps> & {
    sandbox: SandboxClient<LocalDockerSessionState>;
    backend: CodingBackend;
  },
): CodingOrchestratorDeps {
  return {
    runInTx: tx,
    store,
    secretsStore: codingAuthSecrets(),
    devbaseImage: "cogmo/devbase:test",
    defaultResourceLimits: RESOURCE_LIMITS,
    taskTtlMs: 60_000,
    worktreesDir: join(baseDir, "worktrees"),
    askpassBaseDir: join(baseDir, "askpass"),
    ...overrides,
  };
}

// `inngest` is required by runCodingExecute for emit-task-failed and
// emit-cli-done.
const fakeInngestShared = { send: vi.fn().mockResolvedValue(undefined) };
const stepSendEvent = makeStepSendEvent(fakeInngestShared);

beforeEach(() => {
  vi.clearAllMocks();
});

// ──────────────────────────────────────────────────────────────────────
// runCodingExecute — slice 2.0f
// ──────────────────────────────────────────────────────────────────────

interface RecordingExecuteStream {
  text: string[];
  toolCalls: string[];
  toolResults: { tool: string; ok: boolean; summary?: string }[];
  completed: boolean[];
  failed: string[];
  handle: ExecuteStreamHandle;
}

function recordingExecuteStream(): RecordingExecuteStream {
  const out: RecordingExecuteStream = {
    text: [],
    toolCalls: [],
    toolResults: [],
    completed: [],
    failed: [],
    handle: undefined!,
  };
  out.handle = {
    started: async () => {},
    appendText: async (delta) => {
      out.text.push(delta);
    },
    toolCall: async (tool) => {
      out.toolCalls.push(tool);
    },
    toolResult: async (tool, ok, summary) => {
      out.toolResults.push(summary === undefined ? { tool, ok } : { tool, ok, summary });
    },
    complete: async (ok) => {
      out.completed.push(ok);
    },
    fail: async (reason) => {
      out.failed.push(reason);
    },
  };
  return out;
}

/**
 * Bring a freshly inserted task to the post-plan-phase state so
 * runCodingExecute's preconditions are satisfied: status =
 * awaiting_approval, sessionId set, planApprovedAt set, worktreeAssignment
 * set, containerId set (and a real containers row to satisfy the FK).
 */
async function seedExecutableTask(
  repo: CodingRepoRow,
): Promise<{ task: CodingTaskRow; dockerId: string }> {
  const task = await tx((trx) =>
    store.insertTask(trx, {
      repoId: repo.id,
      goal: "execute me",
      triggerSource: "user",
      backend: "claude",
    }),
  );
  await parkCodingTaskAt(tx, store, task.id, "planning");
  await tx((trx) =>
    store.setTaskWorktreeAssignment(trx, task.id, {
      type: "host-path",
      branch: "cogmo/abc",
      worktreePath: join(baseDir, "worktrees", "cogmo", "abc"),
    }),
  );
  await tx((trx) => store.setTaskSessionId(trx, task.id, "sess-from-plan"));
  // Stamp plan_approved_at via the atomic helper so the test exercises
  // the same path the callback handler uses in production.
  await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");
  const approval = await tx((trx) => store.approvePlanIfPending(trx, task.id, new Date()));
  expect(approval.kind).toBe("approved");

  // Seed a real containers row + record its dockerId so findLiveContainer
  // discovers something. Not required for the recreate path, but keeps
  // the happy-path test honest about what production does.
  const dockerId = `docker-${Math.random().toString(36).slice(2)}`;
  const containerRow = await tx((trx) =>
    sandboxStore.insertContainer(trx, {
      dockerId,
      parentId: null,
      rootTaskId: task.id,
      depth: 0,
      image: "cogmo/devbase:test-2",
      runtime: "runc",
      labels: {
        "cogmo.managed": "true",
        "cogmo.instance": instanceId,
        "cogmo.root_task": task.id,
        "cogmo.parent": "",
        "cogmo.depth": "0",
      },
      resourceLimits: RESOURCE_LIMITS,
      ttlExpiresAt: new Date(Date.now() + 60_000),
      instanceId,
    }),
  );
  await tx((trx) =>
    sandboxStore.transitionContainerStatus(trx, {
      id: containerRow.id,
      from: "starting",
      to: "running",
      at: new Date(),
    }),
  );
  await parkCodingTaskAt(tx, store, task.id, "planning");
  await tx((trx) => store.setTaskContainerId(trx, task.id, containerRow.id));

  const reloaded = await tx((trx) => store.getTask(trx, task.id));
  if (!reloaded) throw new Error("seedExecutableTask: reload failed");
  return { task: reloaded, dockerId };
}

// Shared fakes for the runCodingExecute tests. The pending_verify path
// emits `coding/task/cli-done` (slice 4.0h handoff) — a no-op send is
// required to avoid the orchestrator throwing on the emit step.
const fakeInngest = fakeInngestShared;

describe("runCodingExecute", () => {
  it("happy path: container reused, deltas streamed, status → pending_verify, usage persisted", async () => {
    const repo = await seedRepo();
    const { task, dockerId } = await seedExecutableTask(repo);
    const { sandbox, createCalls, stopCalls, setExistingSession } = fakeSandbox();
    // Make `tryResumeByTaskId` return a session — production reuses it
    // instead of creating a new container.
    setExistingSession({
      type: "local-docker",
      taskId: task.id,
      containerRowId: "row-x",
      dockerId,
    });

    const stream = recordingExecuteStream();
    const backend = executeBackendYielding([
      { kind: "session_started", sessionId: "sess-from-plan" },
      { kind: "text_delta", text: "Adding foo()...\n" },
      { kind: "tool_call", tool: "Read", input: { file_path: "foo.ts" } },
      { kind: "tool_result", tool: "Read", ok: true, summary: "export fn" },
      { kind: "tool_call", tool: "Edit", input: {} },
      { kind: "tool_result", tool: "Edit", ok: true },
      {
        kind: "complete",
        exitCode: 0,
        isError: false,
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.05 },
      },
    ]);

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("pending_verify");
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.status).toBe("pending_verify");
    expect(reloaded?.resourceUsage).toEqual({
      tokens_input: 100,
      tokens_output: 20,
      cost_usd: 0.05,
    });

    // Container reused — no new createTaskContainer call.
    expect(createCalls).toHaveLength(0);
    // Teardown still runs at the grace boundary.
    expect(stopCalls).toEqual([task.id]);

    expect(stream.text).toEqual(["Adding foo()...\n"]);
    expect(stream.toolCalls).toEqual(["Read", "Edit"]);
    expect(stream.toolResults).toEqual([
      { tool: "Read", ok: true, summary: "export fn" },
      { tool: "Edit", ok: true },
    ]);
    expect(stream.completed).toEqual([true]);
    expect(stream.failed).toEqual([]);
  });

  it("records a non-Error throw as the failure reason", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox } = fakeSandbox();
    const backend: CodingBackend = {
      fix: () => throwingPlan("fix not exercised by this test"),
      plan: () => throwingPlan("plan not exercised by this test"),
      execute: () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => Promise.reject("sandbox went away"),
        }),
      }),
    };

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result).toEqual({
      status: "failed",
      failure: { reason: "unexpected_error", detail: "sandbox went away" },
    });
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.failureReason).toBe("unexpected_error");
    expect(reloaded?.failureDetail).toBe("sandbox went away");
  });

  it("records a thrown error's cause in the failure reason", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox } = fakeSandbox();
    const stream = recordingExecuteStream();
    const thrown = new Error("exec failed", { cause: new Error("socket hang up") });
    const backend: CodingBackend = {
      fix: () => throwingPlan("fix not exercised by this test"),
      plan: () => throwingPlan("plan not exercised by this test"),
      execute: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(thrown) }),
      }),
    };

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    const detail = "exec failed (socket hang up)";
    expect(result).toEqual({ status: "failed", failure: { reason: "unexpected_error", detail } });
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.failureReason).toBe("unexpected_error");
    expect(reloaded?.failureDetail).toBe(detail);
    expect(stream.failed).toEqual([`Unexpected error: ${detail}`]);
  });

  it("catch path: the chat message, return value, row and event carry one masked reason", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox } = fakeSandbox();
    const stream = recordingExecuteStream();
    const thrown = new Error(
      `sandbox env dump: CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-${"z".repeat(40)}`,
    );
    const backend: CodingBackend = {
      fix: () => throwingPlan("fix not exercised by this test"),
      plan: () => throwingPlan("plan not exercised by this test"),
      execute: () => ({
        [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(thrown) }),
      }),
    };

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    const masked = "sandbox env dump: CLAUDE_CODE_OAUTH_TOKEN=sk-ant-REDACTED";
    const failure = { reason: "unexpected_error", detail: masked };
    expect(result).toEqual({ status: "failed", failure });
    expect(stream.failed).toEqual([`Unexpected error: ${masked}`]);
    expect((await tx((trx) => store.getTask(trx, task.id)))?.failureDetail).toBe(masked);
    expect(fakeInngestShared.send).toHaveBeenCalledWith(
      expect.objectContaining({ data: { taskId: task.id, reason: failure.reason } }),
    );
  });

  it("stops on a Cancel during the session: stays cancelled, reclaims, no hand-off to verify", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox, stopCalls } = fakeSandbox();
    const secrets = codingAuthSecrets();
    const stream = recordingExecuteStream();
    fakeInngest.send.mockClear();
    // A Cancel tap landing while `execute-cli` streams.
    const backend: CodingBackend = {
      fix: () => throwingPlan("fix not exercised by this test"),
      plan: () => throwingPlan("plan not exercised by this test"),
      execute: async function* () {
        yield { kind: "text_delta", text: "Editing\n" };
        await tx((trx) => store.cancelTaskIfActive(trx, task.id, "user_cancelled"));
        yield { kind: "complete", exitCode: 0, isError: false };
      },
    };

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({
        sandbox,
        backend,
        secretsStore: secrets,
        openExecuteStream: async () => stream.handle,
      }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result).toEqual({ status: "skipped" });
    // Worktree teardown is the only thing on this path that looks up the
    // repo's GitHub identity (for the WIP push).
    expect(secrets.getSecret).toHaveBeenCalledWith(expect.anything(), "github_identity:default");
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.status).toBe("cancelled");
    expect(fakeInngest.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "coding/task/cli-done" }),
    );
    expect(stream.completed).toEqual([]);
    expect(stream.failed).toEqual(["Task cancelled while executing."]);
    expect(stopCalls).toEqual([task.id]);
  });

  it("stops on a Cancel during a failing session: stays cancelled, reclaims, no failure recorded", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox, stopCalls } = fakeSandbox();
    const stream = recordingExecuteStream();
    // A Cancel tap lands while `execute-cli` streams, and the session then
    // exits with an error.
    const backend: CodingBackend = {
      fix: () => throwingPlan("fix not exercised by this test"),
      plan: () => throwingPlan("plan not exercised by this test"),
      execute: async function* () {
        yield { kind: "text_delta", text: "Editing\n" };
        await tx((trx) => store.cancelTaskIfActive(trx, task.id, "user_cancelled"));
        yield { kind: "complete", exitCode: 2, isError: true };
      },
    };

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result).toEqual({ status: "skipped" });
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.status).toBe("cancelled");
    expect(reloaded?.failureReason).toBe("user_cancelled");
    expect(fakeInngest.send).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "coding/task/failed" }),
    );
    expect(stream.completed).toEqual([]);
    expect(stream.failed).toEqual(["Task cancelled while executing."]);
    expect(stopCalls).toEqual([task.id]);
    // The reclaim reaped the sandbox, so the usage record says when.
    const sb = expectDefined(reloaded?.resourceUsage?.sandbox, "resource_usage.sandbox");
    expect(Number.isFinite(Date.parse(expectDefined(sb.deleted_at, "deleted_at")))).toBe(true);
  });

  it("recreates container when no live one exists (reaper got it during long approval)", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox, createCalls, stopCalls } = fakeSandbox();
    // tryResumeByTaskId returns null by default → triggers the recreate branch.

    const stream = recordingExecuteStream();
    const backend = executeBackendYielding([
      { kind: "session_started", sessionId: "sess-from-plan" },
      { kind: "complete", exitCode: 0, isError: false },
    ]);

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("pending_verify");
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.taskId).toBe(task.id);
    expect(stopCalls).toEqual([task.id]);

    // Phase 3c.5 — fresh-create branch persists raw sandbox lifecycle
    // (backend + start/end ISO timestamps + reserved resources) into
    // `resource_usage.sandbox`. The schema is honest: no computed
    // cpu_seconds, since the block records what was provisioned.
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    const sb = expectDefined(reloaded?.resourceUsage?.sandbox, "resource_usage.sandbox");
    expect(sb.backend).toBe("fake");
    expect(sb.provisioned).toEqual({
      cpu: RESOURCE_LIMITS.cpus,
      memory_bytes: RESOURCE_LIMITS.memory_bytes,
    });
    // Both timestamps are ISO-8601 datetimes; deleted_at >= created_at.
    const deletedAtIso = expectDefined(sb.deleted_at, "resource_usage.sandbox.deleted_at");
    const createdAt = Date.parse(sb.created_at);
    const deletedAt = Date.parse(deletedAtIso);
    expect(Number.isFinite(createdAt)).toBe(true);
    expect(Number.isFinite(deletedAt)).toBe(true);
    expect(deletedAt).toBeGreaterThanOrEqual(createdAt);
  });

  it("a recreated container carries the saved base as COGMO_VERIFY_BASE", async () => {
    const baseSha = "0123456789abcdef0123456789abcdef01234567";
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    await tx((trx) =>
      store.setTaskWorktreeAssignment(trx, task.id, {
        type: "host-path",
        branch: "cogmo/abc",
        worktreePath: join(baseDir, "worktrees", "cogmo", "abc"),
        baseSha,
      }),
    );
    const { sandbox, createCalls } = fakeSandbox();

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({
        sandbox,
        backend: executeBackendYielding([
          { kind: "session_started", sessionId: "sess-from-plan" },
          { kind: "complete", exitCode: 0, isError: false },
        ]),
      }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("pending_verify");
    expect(createCalls).toHaveLength(1);
    expect(createCalls[0]?.env).toMatchObject({ COGMO_VERIFY_BASE: baseSha });
  });

  it("backend reports error → status=failed, sandbox stopped, stream failed (not completed)", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox, stopCalls } = fakeSandbox();
    const stream = recordingExecuteStream();
    const backend = executeBackendYielding([
      { kind: "session_started", sessionId: "sess-from-plan" },
      { kind: "text_delta", text: "trying...\n" },
      { kind: "complete", exitCode: 2, isError: true },
    ]);

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("failed");
    expect(result.failure).toEqual({ reason: "cli_exit_error", detail: "claude exit code 2" });
    expect((await tx((trx) => store.getTask(trx, task.id)))?.status).toBe("failed");
    expect(stopCalls).toEqual([task.id]);
    expect(stream.completed).toEqual([false]);
    expect(stream.failed).toHaveLength(1);
  });

  // Try-path emit shape — `runCodingExecute`'s `isError` branch must
  // emit through `stepSendEvent` with the same `task-failed-${taskId}`
  // idempotency id as the catch path. Reconcile-driven re-emits dedupe
  // against this one if they ever race.
  it("try path: isError emit payload carries idempotency id", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox } = fakeSandbox();
    const stream = recordingExecuteStream();
    const backend = executeBackendYielding([
      { kind: "session_started", sessionId: "sess-X" },
      { kind: "complete", exitCode: 2, isError: true },
    ]);
    const payloads: unknown[] = [];
    const capturingStepSendEvent = (async (_: string, payload: unknown) => {
      payloads.push(payload);
      return { ids: [] };
    }) as never;

    await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox, backend, openExecuteStream: async () => stream.handle }),
      stepRun,
      stepSendEvent: capturingStepSendEvent,
      inngest: fakeInngest,
    });

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      name: "coding/task/failed",
      id: `task-failed-${task.id}`,
      data: { taskId: task.id },
    });
  });

  it("adopts a legacy row once, then skips the next delivery for it", async () => {
    // Migration 0054 left every existing row with a NULL claimant. Matching
    // strictly on run id would strand those — `skipped`, no failure event,
    // nothing for reconcile. But merely waving NULL through is worse than it
    // looks: nothing writes the claimant, so NULL never clears and *every*
    // later delivery resumes the task, each minting its own sandbox and paid
    // CLI session. The claim's UPDATE adopts the row instead, which binds it
    // to exactly one run.
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    // A transition without a run id writes no claimant — what a pre-0054 row
    // looks like after its claim step ran on the old code.
    await tx((trx) => store.transitionTaskStatus(trx, task.id, "awaiting_approval", "executing"));
    expect((await tx((trx) => store.getTask(trx, task.id)))?.claimedByRunId).toBeNull();

    const backend = executeBackendYielding([{ kind: "complete", exitCode: 0, isError: false }]);
    const adopted = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-first",
      deps: makeDeps({ sandbox: fakeSandbox().sandbox, backend }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });
    expect(adopted.status).toBe("pending_verify");

    // Put it back to `executing` to model a second delivery arriving while
    // the row still carries the first run's claim.
    await tx((trx) => store.transitionTaskStatus(trx, task.id, "pending_verify", "executing"));
    expect((await tx((trx) => store.getTask(trx, task.id)))?.claimedByRunId).toBe("run-first");

    const second = fakeSandbox();
    const skipped = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-second",
      deps: makeDeps({ sandbox: second.sandbox, backend }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });
    expect(skipped.status).toBe("skipped");
    expect(second.createCalls).toHaveLength(0);
  });

  it("resumes its own claim, and skips a row another run left in `executing`", async () => {
    // `executing` is this transition's own target, so status alone cannot say
    // whether this run's earlier attempt committed the UPDATE and lost the
    // step result, or a dead run left the row here and this is a duplicate
    // delivery. The two want opposite handling — resume, versus don't mint a
    // second sandbox and a second paid CLI session — so the claimant decides.
    const repo = await seedRepo();

    // Ours: the row records this run as the claimant.
    const mine = await seedExecutableTask(repo);
    await tx((trx) =>
      store.transitionTaskStatus(trx, mine.task.id, "awaiting_approval", "executing", {
        claim: "run-test",
      }),
    );
    const backend = executeBackendYielding([{ kind: "complete", exitCode: 0, isError: false }]);
    const resumed = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: mine.task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox: fakeSandbox().sandbox, backend }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });
    expect(resumed.status).toBe("pending_verify");

    // Someone else's: a different run claimed it, so this delivery stands down.
    const theirs = await seedExecutableTask(repo);
    await tx((trx) =>
      store.transitionTaskStatus(trx, theirs.task.id, "awaiting_approval", "executing", {
        claim: "run-other",
      }),
    );
    const other = fakeSandbox();
    const skipped = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: theirs.task.id,
      runId: "run-test",
      deps: makeDeps({ sandbox: other.sandbox, backend }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });
    expect(skipped.status).toBe("skipped");
    expect(other.createCalls).toHaveLength(0);
    expect((await tx((trx) => store.getTask(trx, theirs.task.id)))?.status).toBe("executing");
  });

  it("the execute claim is refused for a plan that was never approved (event fired before the approve handler stamped it)", async () => {
    // `chk_coding_tasks_approval_after_gate` holds `plan_approved_at` set at
    // `executing`, so the claim's UPDATE fails before the run reads the row.
    const repo = await seedRepo();
    const task = await seedTask(repo);
    await parkCodingTaskAt(tx, store, task.id, "planning");
    await tx((trx) => store.setTaskSessionId(trx, task.id, "sess-x"));
    await tx((trx) =>
      store.setTaskWorktreeAssignment(trx, task.id, {
        type: "host-path",
        branch: "cogmo/x",
        worktreePath: join(baseDir, "wt"),
      }),
    );
    await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");
    const { sandbox, createCalls } = fakeSandbox();
    await expect(
      runCodingExecute({
        trigger: { kind: "approved" },
        taskId: task.id,
        runId: "run-test",
        deps: makeDeps({
          sandbox,
          backend: executeBackendYielding([]),
          openExecuteStream: async () => NULL_EXECUTE_STREAM,
        }),
        stepRun,
        stepSendEvent,
        inngest: fakeInngest,
      }),
    ).rejects.toMatchObject({
      cause: { message: expect.stringMatching(/chk_coding_tasks_approval_after_gate/) },
    });
    expect((await tx((trx) => store.getTask(trx, task.id)))?.status).toBe("awaiting_approval");
    expect(createCalls).toHaveLength(0);
  });

  it("throws when session_id is missing (plan phase didn't capture it)", async () => {
    const repo = await seedRepo();
    const task = await seedTask(repo);
    await parkCodingTaskAt(tx, store, task.id, "planning");
    await tx((trx) =>
      store.setTaskWorktreeAssignment(trx, task.id, {
        type: "host-path",
        branch: "cogmo/x",
        worktreePath: join(baseDir, "wt"),
      }),
    );
    await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");
    await tx((trx) => store.approvePlanIfPending(trx, task.id, new Date()));
    const { sandbox } = fakeSandbox();
    const stream = recordingExecuteStream();
    await expect(
      runCodingExecute({
        trigger: { kind: "approved" },
        taskId: task.id,
        runId: "run-test",
        deps: makeDeps({
          sandbox,
          backend: executeBackendYielding([]),
          openExecuteStream: async () => stream.handle,
        }),
        stepRun,
        stepSendEvent,
        inngest: fakeInngest,
      }),
    ).rejects.toThrow(/no session_id/);
    // The miss reaches the execute stream before the throw.
    expect(stream.failed).toEqual([expect.stringMatching(/no session_id/)]);
  });

  it("throws when task not found", async () => {
    const { sandbox } = fakeSandbox();
    await expect(
      runCodingExecute({
        trigger: { kind: "approved" },
        taskId: "019d0000-0000-7000-8000-000000000099",
        runId: "run-test",
        deps: makeDeps({ sandbox, backend: executeBackendYielding([]) }),
        stepRun,
        stepSendEvent,
        inngest: fakeInngest,
      }),
    ).rejects.toThrow(/coding task not found/);
  });

  it("resume path bypasses the OAuth check — secret removed post-plan still executes", async () => {
    // Pins the contract that fixes the orphaned-container leak: when an
    // existing container is found, we never recheck the OAuth secret. The
    // env was baked into the container at plan-phase create time and
    // can't be updated retroactively, so a stale or removed secret here
    // is irrelevant. If we DID check, the throw would cause the existing
    // container to be reaped via `deleteByTaskId` and the user would lose
    // the warm session mid-approval.
    const repo = await seedRepo();
    const { task, dockerId } = await seedExecutableTask(repo);
    const { sandbox, createCalls, stopCalls, setExistingSession } = fakeSandbox();
    setExistingSession({
      type: "local-docker",
      taskId: task.id,
      containerRowId: "row-resume",
      dockerId,
    });
    const stream = recordingExecuteStream();
    const backend = executeBackendYielding([
      { kind: "session_started", sessionId: "sess-from-plan" },
      { kind: "complete", exitCode: 0, isError: false },
    ]);
    const fakeSecrets = mock<SecretsStore>();
    fakeSecrets.getSecret.mockResolvedValue(undefined);

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({
        sandbox,
        backend,
        openExecuteStream: async () => stream.handle,
        secretsStore: fakeSecrets,
      }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("pending_verify");
    expect(createCalls).toHaveLength(0);
    expect(stopCalls).toEqual([task.id]);
    // OAuth check never ran.
    expect(fakeSecrets.getSecret).not.toHaveBeenCalled();
  });

  it("create branch + missing OAuth → failed as credentials_unavailable, no createCalls, deleteByTaskId sweep still fires", async () => {
    // When no container exists (reaper got it during long approval) the
    // token is resolved ahead of `create-container`; a miss takes the
    // failure exit, whose teardown still fires `deleteByTaskId(taskId)`.
    // The sweep is label-indexed and idempotent — with no sandbox created
    // server-side, the label query returns empty and the call is a no-op.
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox, createCalls, stopCalls } = fakeSandbox();
    // tryResumeByTaskId returns null by default → forces create branch.
    const fakeSecrets = mock<SecretsStore>();
    fakeSecrets.getSecret.mockResolvedValue(undefined);

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({
        sandbox,
        backend: executeBackendYielding([]),
        secretsStore: fakeSecrets,
      }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("failed");
    if (result.status === "failed") {
      expect(result.failure?.reason).toBe("credentials_unavailable");
      expect(result.failure?.detail).toMatch(/claude_code_oauth_token/);
    }
    expect(createCalls).toHaveLength(0);
    expect(stopCalls).toEqual([task.id]);
    expect((await tx((trx) => store.getTask(trx, task.id)))?.failureReason).toBe(
      "credentials_unavailable",
    );
  });

  it("a failure before the CLI streams still reaches the execute stream", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);
    const { sandbox } = fakeSandbox();
    vi.mocked(sandbox.create).mockRejectedValueOnce(new Error("docker daemon down"));
    const stream = recordingExecuteStream();

    const result = await runCodingExecute({
      trigger: { kind: "approved" },
      taskId: task.id,
      runId: "run-test",
      deps: makeDeps({
        sandbox,
        backend: executeBackendYielding([]),
        openExecuteStream: async () => stream.handle,
      }),
      stepRun,
      stepSendEvent,
      inngest: fakeInngest,
    });

    expect(result.status).toBe("failed");
    expect(stream.failed).toEqual([expect.stringMatching(/docker daemon down/)]);
    expect(stream.completed).toEqual([]);
  });

  // Mirror of the runCodingTask catch-path contract — write, then
  // emit — for the execute orchestrator.
  it("catch path: the conditional write commits before the emit; an emit failure propagates with the row failed", async () => {
    const repo = await seedRepo();
    const { task } = await seedExecutableTask(repo);

    const { sandbox } = fakeSandbox();
    // `plan` is never invoked on this code path — runCodingExecute
    // only drives `execute`. An empty async iterable satisfies the
    // contract.
    const emptyPlan: AsyncIterable<CodingEvent> = {
      [Symbol.asyncIterator]: async function* () {},
    };
    const throwingBackend: CodingBackend = {
      fix: () => throwingPlan("fix not exercised by this test"),
      plan: () => emptyPlan,
      execute: () => throwingPlan("backend exploded"),
    };
    const sendCalls: { eventName: string; whenStatus: string | null }[] = [];
    const stepSendEventThrowing = (async (_: string, payload: unknown) => {
      const row = await tx((trx) => store.getTask(trx, task.id));
      sendCalls.push({
        eventName: (payload as { name: string }).name,
        whenStatus: row?.status ?? null,
      });
      throw new Error("bus down");
    }) as never;

    await expect(
      runCodingExecute({
        trigger: { kind: "approved" },
        taskId: task.id,
        runId: "run-test",
        deps: makeDeps({ sandbox, backend: throwingBackend }),
        stepRun,
        stepSendEvent: stepSendEventThrowing,
        inngest: fakeInngest,
      }),
    ).rejects.toThrow(/bus down/);

    // The write lands first, so the emit sees `failed`; its failure then
    // fails the run, leaving the task failed and unannounced.
    expect(sendCalls).toEqual([{ eventName: "coding/task/failed", whenStatus: "failed" }]);
    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.status).toBe("failed");
  });
});
