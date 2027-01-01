import { ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectOk } from "../../test/assertions.js";
import {
  fakeCodingSandbox,
  fakeExecHandle,
  HYBRID_IDENTITY,
  identitySecrets,
} from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import type { CodingBackend, CodingEvent } from "./backend.js";
import { runPlanSession } from "./plan-session.js";
import { NULL_PLAN_STREAM, type PlanStreamHandle } from "./progress-stream.js";
import { DrizzleCodingStore } from "./store/index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();
const sandboxStore = new DrizzleSandboxStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const TOKEN = "coding-task-start-t@run-1";
const LIMITS = { cpus: 1, memory_bytes: 1, pids: 1 };
const BOUNDS = { cancellation: new AbortController().signal, intervalMs: 60_000 };

async function planningTask(): Promise<string> {
  const repo = await tx((trx) =>
    store
      .insertRepo(trx, {
        name: "cogmo",
        localPath: "/srv/cogmo",
        defaultBranch: "main",
        remoteUrl: "git@github.com:user/cogmo.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 1000,
        taskWallTimeSeconds: 60,
        maxConcurrentTasks: 1,
      })
      .then(expectOk),
  );
  const task = await tx((trx) =>
    store.insertTask(trx, { repoId: repo.id, goal: "g", triggerSource: "user", backend: "claude" }),
  );
  await tx((trx) =>
    store.transitionTaskStatus(trx, task.id, "queued", "planning", { claim: TOKEN }),
  );
  return task.id;
}

function backend(events: CodingEvent[], before?: () => Promise<void>): CodingBackend {
  return {
    plan: async function* () {
      for (const ev of events) {
        if (ev.kind === "plan_ready" && before) await before();
        yield ev;
      }
    },
    execute: async function* () {},
    fix: async function* () {},
  };
}

function deps(b: CodingBackend, planStream: PlanStreamHandle = NULL_PLAN_STREAM) {
  const sandbox = fakeCodingSandbox();
  // The task's container is live.
  sandbox.setResumable(true);
  return {
    runInTx: tx,
    store,
    owedEvents,
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    sandbox: sandbox.sandbox,
    backend: b,
    planStream: () => planStream,
    secretsStore: mock<SecretsStore>(),
    loadCodingSandboxEnv: async () => ok({ CLAUDE_CODE_OAUTH_TOKEN: "t" }),
    devbaseImage: "devbase",
    defaultResourceLimits: LIMITS,
    taskTtlMs: 60_000,
  };
}

/** A container row for the task, the FK target its `container_id` names. */
async function containerRow(taskId: string): Promise<string> {
  const instance = await tx((trx) => insertSandboxInstance(trx, { host: "test", pid: 1 }));
  const row = await tx((trx) =>
    sandboxStore.insertContainer(trx, {
      dockerId: "docker-new",
      parentId: null,
      rootTaskId: taskId,
      depth: 0,
      image: "devbase",
      runtime: "runc",
      labels: {},
      resourceLimits: LIMITS,
      ttlExpiresAt: new Date(Date.now() + 60_000),
      instanceId: instance.id,
    }),
  );
  return row.id;
}

const PLANNED: CodingEvent[] = [
  { kind: "session_started", sessionId: "sess-1" },
  { kind: "text_delta", text: "## Plan" },
  { kind: "plan_ready", plan: "## Plan\n1. step" },
  { kind: "complete", exitCode: 0, isError: false },
];

describe("runPlanSession", () => {
  it("fails before the CLI starts in an image that cannot sign with the identity's key", async () => {
    const taskId = await planningTask();
    const b = backend(PLANNED);
    const plan = vi.spyOn(b, "plan");
    const sandbox = fakeCodingSandbox(async () => fakeExecHandle({ exitCode: 255 }));
    sandbox.setResumable(true);

    const result = await runPlanSession(
      { ...deps(b), sandbox: sandbox.sandbox, secretsStore: identitySecrets(HYBRID_IDENTITY) },
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
    expect(plan).not.toHaveBeenCalled();
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.failureDetail).toMatch(/ssh-mldsa44-ed25519.*OpenSSH 10\.6/);
  });

  it("writes the session id and the plan under the token, streaming the text", async () => {
    const taskId = await planningTask();
    const appendText = vi.fn<PlanStreamHandle["appendText"]>().mockResolvedValue(undefined);

    const result = await runPlanSession(
      deps(backend(PLANNED), { ...NULL_PLAN_STREAM, appendText }),
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrap()).toBe("completed");
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.sessionId).toBe("sess-1");
    expect(row?.plan).toBe("## Plan\n1. step");
    expect(row?.status).toBe("planning");
    expect(appendText).toHaveBeenCalledWith("## Plan");
  });

  it("records no_plan_produced for a session that ended without a plan", async () => {
    const taskId = await planningTask();

    const result = await runPlanSession(
      deps(backend([{ kind: "complete", exitCode: 0, isError: false }])),
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "no_plan_produced" });
    expect((await tx((trx) => store.getTask(trx, taskId)))?.status).toBe("failed");
  });

  it("records the CLI's error text on the row and returns only the reason", async () => {
    const taskId = await planningTask();

    const result = await runPlanSession(
      deps(
        backend([{ kind: "complete", exitCode: 2, isError: true, errorText: "no model access" }]),
      ),
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "cli_exit_error" });
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.failureDetail).toBe("claude exit code 2: no model access");
  });

  it("records a usage limit with its reset on the row and returns only the reason", async () => {
    const taskId = await planningTask();
    const resetsAt = new Date(Date.now() + 3_600_000);

    const result = await runPlanSession(
      deps(backend([{ kind: "complete", exitCode: 1, isError: true, usageLimit: { resetsAt } }])),
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "usage_limited" });
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row).toMatchObject({ failureReason: "usage_limited", usageResetsAt: resetsAt });
  });

  it("writes no plan once the task was cancelled under the session", async () => {
    const taskId = await planningTask();
    const cancel = async () => {
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    };

    const result = await runPlanSession(
      deps(backend(PLANNED, cancel)),
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("cancelled");
    expect(row?.plan).toBeNull();
  });

  it("runs no session for another run's token", async () => {
    const taskId = await planningTask();
    const plan = vi.fn();

    const result = await runPlanSession(
      deps({ plan, execute: async function* () {}, fix: async function* () {} }),
      { taskId, token: "other@run-2" },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "moved", status: "planning" });
    expect(plan).not.toHaveBeenCalled();
  });

  it("recreates the task container when the recorded one is gone", async () => {
    const taskId = await planningTask();
    await tx((trx) =>
      store.setOwnedTaskFields(trx, taskId, TOKEN, {
        worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath: "/wt/t" },
      }),
    );
    const instance = await tx((trx) => insertSandboxInstance(trx, { host: "test", pid: 1 }));
    const container = await tx((trx) =>
      sandboxStore.insertContainer(trx, {
        dockerId: "docker-new",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "devbase",
        runtime: "runc",
        labels: {
          "cogmo.managed": "true",
          "cogmo.instance": instance.id,
          "cogmo.root_task": taskId,
          "cogmo.parent": "",
          "cogmo.depth": "0",
        },
        resourceLimits: LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: instance.id,
      }),
    );
    const fake = fakeCodingSandbox();
    // A restart reaped the recorded container: nothing live to resume.
    vi.mocked(fake.sandbox.create).mockImplementation(async () => ({
      state: { taskId, containerRowId: container.id, dockerId: "docker-new" },
      execStreaming: vi.fn(),
      exec: vi.fn(),
    }));

    const result = await runPlanSession(
      { ...deps(backend(PLANNED)), sandbox: fake.sandbox },
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrap()).toBe("completed");
    // Only a container that outlives the session is attached to.
    expect(fake.sandbox.tryResumeByTaskId).toHaveBeenCalledWith(taskId, {
      minLifeMs: 40 * 60_000,
    });
    expect(fake.sandbox.create).toHaveBeenCalledTimes(1);
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.containerId).toBe(container.id);
    expect(row?.plan).toBe("## Plan\n1. step");
  });

  it("removes the task's previous containers before it creates one", async () => {
    const taskId = await planningTask();
    await tx((trx) =>
      store.setOwnedTaskFields(trx, taskId, TOKEN, {
        worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath: "/wt/t" },
      }),
    );
    const fake = fakeCodingSandbox();
    const order: string[] = [];
    vi.mocked(fake.sandbox.deleteByTaskId).mockImplementation(async (id) => {
      order.push(`delete ${id}`);
    });
    const containerRowId = await containerRow(taskId);
    vi.mocked(fake.sandbox.create).mockImplementation(async () => {
      order.push("create");
      return {
        state: { taskId, containerRowId, dockerId: "docker-new" },
        execStreaming: vi.fn(),
        exec: vi.fn(),
      };
    });

    const result = await runPlanSession(
      { ...deps(backend(PLANNED)), sandbox: fake.sandbox },
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(order).toEqual([`delete ${taskId}`, "create"]);
    expect(result.isOk()).toBe(true);
  });

  it("records a failure and creates nothing when the previous containers cannot be removed", async () => {
    const taskId = await planningTask();
    await tx((trx) =>
      store.setOwnedTaskFields(trx, taskId, TOKEN, {
        worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath: "/wt/t" },
      }),
    );
    const fake = fakeCodingSandbox();
    vi.mocked(fake.sandbox.deleteByTaskId).mockRejectedValue(new Error("daemon refused"));
    const containerRowId = await containerRow(taskId);
    vi.mocked(fake.sandbox.create).mockResolvedValue({
      state: { taskId, containerRowId, dockerId: "docker-new" },
      execStreaming: vi.fn(),
      exec: vi.fn(),
    });
    const plan = vi.fn(async function* (): AsyncGenerator<CodingEvent> {});

    const result = await runPlanSession(
      {
        ...deps({ plan, execute: async function* () {}, fix: async function* () {} }),
        sandbox: fake.sandbox,
      },
      { taskId, token: TOKEN },
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(fake.sandbox.create).not.toHaveBeenCalled();
    expect(plan).not.toHaveBeenCalled();
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureDetail).toBe("the task's previous container could not be removed");
  });
});
