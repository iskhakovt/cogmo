import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectOk } from "../../test/assertions.js";
import {
  fakeCodingSandbox,
  fakeExecHandle,
  HYBRID_IDENTITY,
  identitySecrets,
  parkCodingTaskAt,
  writeAsPlanRun,
} from "../../test/coding-fixtures.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import type { CodingBackend, CodingEvent, FixContext } from "./backend.js";
import { type RunExecuteSessionArgs, runExecuteSession } from "./execute-session.js";
import type { ExecuteStreamHandle } from "./progress-stream.js";
import { DrizzleCodingStore } from "./store/index.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCodingStore();
const owedEvents = new DrizzleOwedEventStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(async () => {
  await truncateAll(db);
});
afterAll(async () => {
  await close();
});

const TOKEN = "coding-task-execute:plan-approved-t@run-1";
const BOUNDS = { cancellation: new AbortController().signal, intervalMs: 60_000 };

async function insertTask(): Promise<string> {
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
  return task.id;
}

/** A task the approved plan's run has claimed, with the plan's session id. */
async function approvedTask(): Promise<string> {
  const taskId = await insertTask();
  await parkCodingTaskAt(tx, store, taskId, "planning");
  await writeAsPlanRun(tx, store, taskId, { sessionId: "sess-plan" });
  await parkCodingTaskAt(tx, store, taskId, "awaiting_approval");
  await tx((trx) => store.approvePlanIfPending(trx, taskId, new Date()));
  await tx((trx) =>
    store.transitionTaskStatus(trx, taskId, "awaiting_approval", "executing", { claim: TOKEN }),
  );
  return taskId;
}

/** A task a fix pass's run has claimed at pass 1. */
async function fixTask(): Promise<string> {
  const taskId = await insertTask();
  await parkCodingTaskAt(tx, store, taskId, "pending_fix");
  await tx((trx) =>
    store.transitionTaskStatus(trx, taskId, "pending_fix", "executing", {
      claim: TOKEN,
      fixPasses: 1,
    }),
  );
  return taskId;
}

function backend(events: CodingEvent[], before?: () => Promise<void>) {
  const run = async function* (): AsyncGenerator<CodingEvent> {
    if (before) await before();
    for (const ev of events) yield ev;
  };
  const execute = vi.fn<CodingBackend["execute"]>(run);
  const fix = vi.fn<CodingBackend["fix"]>(run);
  return { plan: async function* () {}, execute, fix } satisfies CodingBackend;
}

function deps(b: CodingBackend, opts: { resumable: boolean; execExitCode?: number }) {
  const fake = fakeCodingSandbox(async () => fakeExecHandle({ exitCode: opts.execExitCode ?? 0 }));
  fake.setResumable(opts.resumable);
  const stream = mock<ExecuteStreamHandle>();
  stream.started.mockResolvedValue(undefined);
  stream.appendText.mockResolvedValue(undefined);
  return {
    stream,
    deps: {
      runInTx: tx,
      store,
      owedEvents,
      relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
      sandbox: fake.sandbox,
      secretsStore: identitySecrets(),
      backend: b,
      executeStream: () => stream,
    },
  };
}

const STATE = {
  taskId: "t",
  containerRowId: "row-1",
  dockerId: "docker-1",
} as const;

const COMPLETED: CodingEvent[] = [
  { kind: "session_started", sessionId: "sess-exec" },
  { kind: "text_delta", text: "editing" },
  {
    kind: "complete",
    exitCode: 0,
    isError: false,
    usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.01 },
  },
];

function args(taskId: string, overrides: Partial<RunExecuteSessionArgs> = {}) {
  return {
    taskId,
    token: TOKEN,
    state: STATE,
    session: "resume",
    fixPass: 0,
    ...overrides,
  } as const;
}

describe("runExecuteSession", () => {
  it("resumes the plan's session in the run's container and sets its usage under the token", async () => {
    const taskId = await approvedTask();
    const b = backend(COMPLETED);
    const d = deps(b, { resumable: true });

    const result = await runExecuteSession(d.deps, args(taskId), BOUNDS);

    expect(result._unsafeUnwrap()).toEqual({ tokens: { input: 100, output: 20 } });
    expect(b.execute).toHaveBeenCalledWith(expect.anything(), "sess-plan");
    expect(d.stream.started).toHaveBeenCalledTimes(1);
    expect(d.stream.appendText).toHaveBeenCalledWith("editing");
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("executing");
    expect(row?.sessionId).toBe("sess-plan");
    expect(row?.resourceUsage).toEqual({ tokens_input: 100, tokens_output: 20, cost_usd: 0.01 });
  });

  it.each(["resume", "fix"] as const)(
    "fails before a %s session in an image that cannot sign with the identity's key",
    async (session) => {
      const taskId = await approvedTask();
      const b = backend(COMPLETED);
      const d = deps(b, { resumable: true, execExitCode: 255 });

      const result = await runExecuteSession(
        { ...d.deps, secretsStore: identitySecrets(HYBRID_IDENTITY) },
        args(taskId, { session }),
        BOUNDS,
      );

      expect(result._unsafeUnwrapErr()).toEqual({
        kind: "recorded",
        reason: "credentials_unavailable",
      });
      expect(b.execute).not.toHaveBeenCalled();
      expect(b.fix).not.toHaveBeenCalled();
    },
  );

  it("fails sandbox_not_released, running no session, when the run's container is not this process's", async () => {
    const taskId = await approvedTask();
    const b = backend(COMPLETED);
    // `tryResumeByTaskId` skips a container another process instance started.
    const d = deps(b, { resumable: false });

    const result = await runExecuteSession(d.deps, args(taskId), BOUNDS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(b.execute).not.toHaveBeenCalled();
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("failed");
    expect(row?.failureReason).toBe("sandbox_not_released");
  });

  it("fails sandbox_not_released when the live container is not the one the run holds", async () => {
    const taskId = await approvedTask();
    const b = backend(COMPLETED);
    const d = deps(b, { resumable: true });

    const result = await runExecuteSession(
      d.deps,
      args(taskId, { state: { ...STATE, dockerId: "docker-gone" } }),
      BOUNDS,
    );

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(b.execute).not.toHaveBeenCalled();
  });

  it("records the CLI's error text on the row and returns only the reason", async () => {
    const taskId = await approvedTask();
    const d = deps(
      backend([{ kind: "complete", exitCode: 3, isError: true, errorText: "no model access" }]),
      {
        resumable: true,
      },
    );

    const result = await runExecuteSession(d.deps, args(taskId), BOUNDS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "cli_exit_error" });
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.failureDetail).toBe("claude exit code 3: no model access");
  });

  it("records a usage limit with its reset on the row and returns only the reason", async () => {
    const taskId = await approvedTask();
    const resetsAt = new Date(Date.now() + 3_600_000);
    const d = deps(
      backend([{ kind: "complete", exitCode: 1, isError: true, usageLimit: { resetsAt } }]),
      { resumable: true },
    );

    const result = await runExecuteSession(d.deps, args(taskId), BOUNDS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "usage_limited" });
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row).toMatchObject({ failureReason: "usage_limited", usageResetsAt: resetsAt });
  });

  it("writes nothing once the task was cancelled under the session", async () => {
    const taskId = await approvedTask();
    const cancel = async () => {
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    };
    const d = deps(backend(COMPLETED, cancel), { resumable: true });

    const result = await runExecuteSession(d.deps, args(taskId), BOUNDS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.status).toBe("cancelled");
    expect(row?.resourceUsage).toBeNull();
  });

  it("runs no session for another run's token", async () => {
    const taskId = await approvedTask();
    const b = backend(COMPLETED);
    const d = deps(b, { resumable: true });

    const result = await runExecuteSession(d.deps, args(taskId, { token: "other@run-2" }), BOUNDS);

    expect(result._unsafeUnwrapErr()).toEqual({ kind: "left", via: "moved", status: "executing" });
    expect(b.execute).not.toHaveBeenCalled();
  });

  it("runs a fix pass on the refusal's findings and adds its usage once per pass", async () => {
    const taskId = await fixTask();
    const b = backend(COMPLETED);
    const d = deps(b, { resumable: true });
    const fixArgs = args(taskId, { session: "fix", fixPass: 1 });

    expect(expectOk(await runExecuteSession(d.deps, fixArgs, BOUNDS))).toEqual({
      tokens: { input: 100, output: 20 },
    });
    // A retried attempt of the same pass counts nothing again.
    expectOk(await runExecuteSession(d.deps, fixArgs, BOUNDS));

    expect(b.execute).not.toHaveBeenCalled();
    const fix: FixContext = expect.objectContaining({
      cause: {
        kind: "refused",
        findings: ["ruff: skills/echo/skill.py:1:1: E501 Line too long"],
      },
    });
    expect(b.fix).toHaveBeenCalledWith(expect.anything(), fix);
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.resourceUsage).toMatchObject({
      tokens_input: 100,
      tokens_output: 20,
      counted_fix_pass: 1,
    });
  });
});
