/**
 * Inngest replay tests for the plan (`coding-task-start`) and execute
 * (`coding-task-execute`) orchestrators.
 *
 * Driven through `@inngest/test`, whose engine re-invokes the whole function
 * body once per step boundary with earlier steps served from cache — what
 * production does on every clean run, not a retry simulation. Anything left
 * in the bare body therefore runs N+1 times for N steps.
 *
 * Pinned here: the billable CLI session runs once per task and emits its
 * progress once; neither orchestrator short-circuits on a status its own
 * step wrote; a genuinely duplicate event still skips.
 *
 * See .agents/rules/inngest.md and design/crash-recovery.md.
 */

import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { InngestTestEngine, mockCtx } from "@inngest/test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { inngest } from "../../inngest/client.js";
import type { EventPublisher } from "../../inngest/durable.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import {
  codingAuthSecrets,
  codingRepoRow,
  codingTaskRow,
  FIXTURE_TASK_ID,
  fakeCodingSandbox,
  statefulCodingStore,
} from "../../test/coding-fixtures.js";
import { emittedEventNames, fakeRunInTx, spyOnInngestSend } from "../../test/factories.js";
import type { CodingBackend, CodingEvent, FixContext } from "./backend.js";
import {
  type CodingOrchestratorDeps,
  createCodingExecuteOrchestrator,
  createCodingOrchestrator,
} from "./orchestrator.js";
import type { ExecuteStreamHandle, PlanStreamHandle } from "./progress-stream.js";
import type { CodingTaskRow } from "./store/index.js";

const execFileP = promisify(execFile);

let baseDir: string;
let repoPath: string;
let sendSpy: ReturnType<typeof spyOnInngestSend>;

beforeAll(async () => {
  // `allocate-worktree` clones for real, so the plan orchestrator needs an
  // actual repository behind `repo.localPath`.
  baseDir = mkdtempSync(join(tmpdir(), "cogmo-replay-test-"));
  repoPath = join(baseDir, "repo");
  await execFileP("git", ["init", "--initial-branch=main", repoPath]);
  await execFileP("git", ["-C", repoPath, "config", "user.email", "t@t"]);
  await execFileP("git", ["-C", repoPath, "config", "user.name", "t"]);
  await execFileP("git", ["-C", repoPath, "config", "commit.gpgsign", "false"]);
  writeFileSync(join(repoPath, "README.md"), "x");
  await execFileP("git", ["-C", repoPath, "add", "."]);
  await execFileP("git", ["-C", repoPath, "commit", "-m", "init"]);
});

afterAll(() => {
  rmSync(baseDir, { recursive: true, force: true });
});

beforeEach(() => {
  // The tests publish through the client, whose `send` drives
  // `inngest._send`; without a stub each emit waits out an ECONNREFUSED retry
  // against a dev server that isn't running.
  sendSpy = spyOnInngestSend(inngest);
  sendSpy.mockResolvedValue({ ids: [] });
});

afterEach(() => {
  vi.restoreAllMocks();
});

const PLAN_EVENTS: CodingEvent[] = [
  { kind: "session_started", sessionId: "sess-AAA" },
  { kind: "text_delta", text: "## Plan\n" },
  { kind: "plan_ready", plan: "## Plan\n1. Do X\n" },
  { kind: "complete", exitCode: 0, isError: false },
];

const EXECUTE_EVENTS: CodingEvent[] = [
  { kind: "session_started", sessionId: "sess-AAA" },
  { kind: "text_delta", text: "Editing foo.ts\n" },
  {
    kind: "complete",
    exitCode: 0,
    isError: false,
    usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.05 },
  },
];

/** Counts invocations so a per-boundary re-entry shows up as a second call. */
function countingBackend(events: {
  plan?: CodingEvent[];
  execute?: CodingEvent[];
  fix?: CodingEvent[];
}): {
  backend: CodingBackend;
  planCalls: () => number;
  executeCalls: () => number;
  /** Each fix session's context, as the backend received it. */
  fixCalls: () => ReadonlyArray<FixContext>;
} {
  let planCalls = 0;
  let executeCalls = 0;
  const fixCalls: FixContext[] = [];
  return {
    backend: {
      plan: async function* () {
        planCalls++;
        for (const ev of events.plan ?? []) yield ev;
      },
      execute: async function* () {
        executeCalls++;
        for (const ev of events.execute ?? []) yield ev;
      },
      fix: async function* (_ctx, fix) {
        fixCalls.push(fix);
        for (const ev of events.fix ?? []) yield ev;
      },
    },
    planCalls: () => planCalls,
    executeCalls: () => executeCalls,
    fixCalls: () => fixCalls,
  };
}

function recordingPlanStream(): {
  handle: PlanStreamHandle;
  text: string[];
  finalized: string[];
  failed: string[];
} {
  const text: string[] = [];
  const finalized: string[] = [];
  const failed: string[] = [];
  return {
    text,
    finalized,
    failed,
    handle: {
      appendText: async (delta) => {
        text.push(delta);
      },
      finalize: async (plan) => {
        finalized.push(plan);
      },
      fail: async (message) => {
        failed.push(message);
      },
    },
  };
}

function recordingExecuteStream(): {
  handle: ExecuteStreamHandle;
  started: () => number;
  text: () => string[];
} {
  let started = 0;
  const text: string[] = [];
  return {
    started: () => started,
    text: () => text,
    handle: {
      started: async () => {
        started++;
      },
      appendText: async (delta) => {
        text.push(delta);
      },
      toolCall: async () => {},
      toolResult: async () => {},
      complete: async () => {},
      fail: async () => {},
    },
  };
}

function makeDeps(overrides: Partial<CodingOrchestratorDeps>): CodingOrchestratorDeps {
  return {
    runInTx: fakeRunInTx,
    store: statefulCodingStore(codingTaskRow()).store,
    sandbox: fakeCodingSandbox().sandbox,
    backend: countingBackend({}).backend,
    secretsStore: codingAuthSecrets(),
    devbaseImage: "cogmo/devbase:test",
    defaultResourceLimits: { cpus: 0.5, memory_bytes: 256 * 1024 * 1024, pids: 64 },
    taskTtlMs: 60_000,
    worktreesDir: join(baseDir, "worktrees"),
    askpassBaseDir: join(baseDir, "askpass"),
    ...overrides,
  };
}

/** The plan orchestrator clones `repo.localPath`, so point it at the fixture. */
const localRepo = () => codingRepoRow({ localPath: repoPath, remoteUrl: "git@github.com:u/c.git" });

describe("coding-task-start — Inngest replay", () => {
  it("runs the billable plan session once across the run's step boundaries", async () => {
    const { store, current } = statefulCodingStore(codingTaskRow(), localRepo());
    const backend = countingBackend({ plan: PLAN_EVENTS });
    const planStream = recordingPlanStream();
    const fn = createCodingOrchestrator(
      makeDeps({
        store,
        backend: backend.backend,
        openPlanStream: async () => planStream.handle,
      }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "awaiting_approval", plan: "## Plan\n1. Do X\n" });
    expect(current().status).toBe("awaiting_approval");

    // The load-bearing assertion. `backend.plan` spawns a paid `claude -p`
    // session with no `--resume`, so a bare-body call would replan from
    // scratch at each of the ~8 remaining boundaries and re-render the plan
    // into the user's message every time.
    expect(backend.planCalls()).toBe(1);
    expect(planStream.text).toEqual(["## Plan\n"]);
    expect(planStream.finalized).toEqual(["## Plan\n1. Do X\n"]);
  });

  it("a run in flight across the deploy that replaced `set-status-failed` still announces the failure", async () => {
    // The superseded step wrote `failed` and memoized `void`; the claim and
    // the failed plan session are in state. `transition-failed` executes
    // once, finds the row `already_terminal` at `failed`, and the failure
    // flow — the event, the teardown — carries on as recorded.
    const { store, current } = statefulCodingStore(
      codingTaskRow({
        status: "failed",
        failureReason: "cli_exit_error",
        failureDetail: "plan exited with code 2",
      }),
      localRepo(),
    );
    const backend = countingBackend({ plan: PLAN_EVENTS });
    const sandbox = fakeCodingSandbox();
    const fn = createCodingOrchestrator(
      makeDeps({ store, backend: backend.backend, sandbox: sandbox.sandbox }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
      steps: [
        { id: "claim-task-planning", handler: () => ({ kind: "transitioned" }) },
        {
          id: "plan-cli",
          handler: () => ({ isError: true, failureReason: "plan exited with code 2" }),
        },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    // The memoized `plan-cli` result predates `failure`: its `failureReason`
    // text reads as the `cli_exit_error` detail.
    expect(result).toEqual({
      status: "failed",
      failure: { reason: "cli_exit_error", detail: "plan exited with code 2" },
    });
    expect(current().status).toBe("failed");
    expect(backend.planCalls()).toBe(0);
    expect(emittedEventNames(sendSpy)).toContain("coding/task/failed");
    // Once each, despite the replays: `teardown-worktree` reaps the task's
    // containers and then its salvage container, and `teardown` sweeps.
    expect(sandbox.teardownCalls()).toBe(3);
  });

  it("a run in flight that allocated before `check-credentials` existed tears down on a missing token", async () => {
    // Allocation and the container are memoized from before the deploy; the
    // new step runs for the first time and finds the token gone. The failure
    // exit must reap the worktree and sandbox those steps left.
    const worktreePath = join(baseDir, "worktrees", "cogmo", "in-flight");
    const { store, current } = statefulCodingStore(
      codingTaskRow({
        status: "planning",
        worktreeAssignment: { type: "host-path", branch: "cogmo/abc", worktreePath },
      }),
      localRepo(),
    );
    const backend = countingBackend({ plan: PLAN_EVENTS });
    const sandbox = fakeCodingSandbox();
    const secretsStore = mock<SecretsStore>();
    secretsStore.getSecret.mockResolvedValue(undefined);
    const fn = createCodingOrchestrator(
      makeDeps({ store, backend: backend.backend, sandbox: sandbox.sandbox, secretsStore }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
      steps: [
        { id: "claim-task-planning", handler: () => ({ kind: "transitioned" }) },
        { id: "allocate-worktree", handler: () => null },
        { id: "ensure-image-present", handler: () => null },
        {
          id: "create-container",
          handler: () => ({
            type: "local-docker",
            taskId: FIXTURE_TASK_ID,
            containerRowId: "row-1",
            dockerId: "docker-1",
          }),
        },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toMatchObject({
      status: "failed",
      failure: { reason: "credentials_unavailable" },
    });
    expect(current().status).toBe("failed");
    expect(sandbox.teardownCalls()).toBe(1);
    expect(backend.planCalls()).toBe(0);
  });

  it("a run in flight whose `allocate-worktree` memoized void proceeds as allocated", async () => {
    // An older build's step returned nothing, which replays as `null`: the
    // worktree is allocated, as the row's assignment says.
    const worktreePath = join(baseDir, "worktrees", "cogmo", "void-allocated");
    const { store, current } = statefulCodingStore(
      codingTaskRow({
        status: "planning",
        worktreeAssignment: { type: "host-path", branch: "cogmo/abc", worktreePath },
      }),
      localRepo(),
    );
    const backend = countingBackend({ plan: PLAN_EVENTS });
    const fn = createCodingOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
      steps: [
        { id: "claim-task-planning", handler: () => ({ kind: "transitioned" }) },
        { id: "allocate-worktree", handler: () => null },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "awaiting_approval", plan: "## Plan\n1. Do X\n" });
    expect(current().status).toBe("awaiting_approval");
    expect(backend.planCalls()).toBe(1);
  });

  it("a memoized `base_missing` allocation ends the task push_failed, naming the base", async () => {
    const baseSha = "89abcdef0123456789abcdef0123456789abcdef";
    const worktreePath = join(baseDir, "worktrees", "cogmo", "base-missing");
    const { store, current } = statefulCodingStore(
      codingTaskRow({
        status: "planning",
        worktreeAssignment: { type: "host-path", branch: "cogmo/abc", worktreePath, baseSha },
      }),
      localRepo(),
    );
    const backend = countingBackend({ plan: PLAN_EVENTS });
    const fn = createCodingOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
      steps: [
        { id: "claim-task-planning", handler: () => ({ kind: "transitioned" }) },
        { id: "allocate-worktree", handler: () => ({ kind: "base_missing", baseSha }) },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({
      status: "failed",
      failure: { reason: "push_failed", detail: expect.stringContaining(baseSha) },
    });
    expect(current()).toMatchObject({ status: "failed", failureReason: "push_failed" });
    expect(current().failureDetail).toContain(baseSha);
    expect(backend.planCalls()).toBe(0);
    expect(emittedEventNames(sendSpy)).toContain("coding/task/failed");
  });

  describe("a step that throws reaches the catch", () => {
    // A `plan-cli` memo no session wrote: the bare body's parse throws on
    // every invocation, as a replayed `StepError` would, and reaches the catch.
    const planCliFailed = { id: "plan-cli", handler: () => ({ isError: true }) };
    const CAUGHT = {
      reason: "unexpected_error",
      detail: expect.stringContaining("an errored session memo carries its failure"),
    };

    it("records the failure once, emits it once, and tells the stream", async () => {
      const { store, current } = statefulCodingStore(codingTaskRow(), localRepo());
      const planStream = recordingPlanStream();
      const fn = createCodingOrchestrator(
        makeDeps({
          store,
          backend: countingBackend({ plan: PLAN_EVENTS }).backend,
          openPlanStream: async () => planStream.handle,
        }),
        inngest,
        inngest,
      );

      const engine = new InngestTestEngine({
        function: fn,
        events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
        steps: [planCliFailed],
      });
      const { result, error } = await engine.execute();

      expect(error).toBeUndefined();
      expect(result).toEqual({ status: "failed", failure: CAUGHT });
      expect(current().status).toBe("failed");
      expect(current().failureReason).toBe("unexpected_error");
      expect(
        emittedEventNames(sendSpy).filter((name) => name === "coding/task/failed"),
      ).toHaveLength(1);
      expect(planStream.failed).toEqual([
        expect.stringMatching(/^Unexpected error: .*an errored session memo carries its failure/s),
      ]);
    });

    it("emits the failure through the publisher in its step, keyed on the task", async () => {
      const { store } = statefulCodingStore(codingTaskRow(), localRepo());
      const publisher = mock<EventPublisher>();
      publisher.send.mockResolvedValue(undefined);
      const fn = createCodingOrchestrator(
        makeDeps({ store, backend: countingBackend({ plan: PLAN_EVENTS }).backend }),
        inngest,
        publisher,
      );

      const { error } = await new InngestTestEngine({
        function: fn,
        events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
        steps: [planCliFailed],
      }).execute();

      expect(error).toBeUndefined();
      expect(publisher.send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          name: "coding/task/failed",
          data: { taskId: FIXTURE_TASK_ID, reason: CAUGHT.reason },
          id: `task-failed-${FIXTURE_TASK_ID}`,
        }),
      );
      expect(emittedEventNames(sendSpy)).not.toContain("coding/task/failed");
    });

    it("a later invocation with the write and the emit memoized reports the failure without re-emitting", async () => {
      const { store } = statefulCodingStore(
        codingTaskRow({
          status: "failed",
          failureReason: "unexpected_error",
          failureDetail: "backend exploded",
        }),
        localRepo(),
      );
      const planStream = recordingPlanStream();
      const fn = createCodingOrchestrator(
        makeDeps({
          store,
          backend: countingBackend({ plan: PLAN_EVENTS }).backend,
          openPlanStream: async () => planStream.handle,
        }),
        inngest,
        inngest,
      );
      const failure = { reason: "unexpected_error", detail: "backend exploded" };

      const engine = new InngestTestEngine({
        function: fn,
        events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
        steps: [
          { id: "claim-task-planning", handler: () => ({ kind: "transitioned" }) },
          planCliFailed,
          {
            id: "record-catch-failure",
            handler: () => ({ transition: { kind: "failed" }, failure }),
          },
          { id: "emit-task-failed", handler: () => ({ ids: [] }) },
        ],
      });
      const { result, error } = await engine.execute();

      expect(error).toBeUndefined();
      expect(result).toEqual({ status: "failed", failure });
      expect(emittedEventNames(sendSpy)).not.toContain("coding/task/failed");
      expect(planStream.failed).toEqual(["Unexpected error: backend exploded"]);
    });
  });

  it("skips a duplicate start event instead of re-planning", async () => {
    // What a re-delivered `coding/task/start` finds once the first run has
    // moved the row past `queued`. Without the conditional transition this
    // mints a second container and pays for a second plan session.
    const { store, current } = statefulCodingStore(
      codingTaskRow({ status: "awaiting_approval", plan: "## Plan\n1. Do X\n" }),
      localRepo(),
    );
    const backend = countingBackend({ plan: PLAN_EVENTS });
    const sandbox = fakeCodingSandbox();
    const fn = createCodingOrchestrator(
      makeDeps({ store, backend: backend.backend, sandbox: sandbox.sandbox }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [{ name: "coding/task/start", data: { taskId: FIXTURE_TASK_ID } }],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "skipped" });
    expect(backend.planCalls()).toBe(0);
    expect(sandbox.sandbox.create).not.toHaveBeenCalled();
    expect(current().status).toBe("awaiting_approval");
  });
});

describe("coding-task-execute — Inngest replay", () => {
  const approvedTask = (overrides: Partial<CodingTaskRow> = {}): CodingTaskRow =>
    codingTaskRow({
      status: "awaiting_approval",
      planApprovedAt: new Date("2026-08-20T00:01:00Z"),
      sessionId: "sess-AAA",
      plan: "## Plan\n1. Do X\n",
      worktreeAssignment: {
        type: "host-path",
        branch: "cogmo/abc",
        worktreePath: join(baseDir, "worktrees", "cogmo", "abc"),
      },
      ...overrides,
    });

  const approvedEvent = {
    name: "coding/task/plan-approved",
    data: { taskId: FIXTURE_TASK_ID, approvedAt: "2026-08-20T00:01:00.000Z" },
  } as const;

  it("does not short-circuit on the `executing` status its own step wrote", async () => {
    const { store, current } = statefulCodingStore(approvedTask(), localRepo());
    const backend = countingBackend({ execute: EXECUTE_EVENTS });
    const stream = recordingExecuteStream();
    const fn = createCodingExecuteOrchestrator(
      makeDeps({
        store,
        backend: backend.backend,
        openExecuteStream: async () => stream.handle,
      }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({ function: fn, events: [approvedEvent] });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    // `set-status-executing` flips the row to `executing` on the first
    // invocation. Every later re-invocation re-reads that row at the top of
    // the body; a bare-body `status !== "awaiting_approval"` guard would
    // return `skipped` there and strand the task mid-execute.
    expect(result).toEqual({ status: "pending_verify" });
    expect(current().status).toBe("pending_verify");
    expect(backend.executeCalls()).toBe(1);
    expect(stream.started()).toBe(1);
    expect(stream.text()).toEqual(["Editing foo.ts\n"]);
  });

  it("reads an `execute-cli` memo predating `failure` as a cli_exit_error", async () => {
    // A run in flight across the deploy memoized `{ isError, failureReason }`;
    // the failure it records carries that text as the detail.
    const { store, current } = statefulCodingStore(approvedTask(), localRepo());
    const backend = countingBackend({ execute: EXECUTE_EVENTS });
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [approvedEvent],
      steps: [
        { id: "set-status-executing", handler: () => ({ kind: "transitioned" }) },
        { id: "try-resume", handler: () => null },
        {
          id: "execute-cli",
          handler: () => ({ isError: true, failureReason: "claude exit code 2" }),
        },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({
      status: "failed",
      failure: { reason: "cli_exit_error", detail: "claude exit code 2" },
    });
    expect(current().failureReason).toBe("cli_exit_error");
    expect(current().failureDetail).toBe("claude exit code 2");
    expect(backend.executeCalls()).toBe(0);
  });

  it("carries on past a memoized `check-credentials` when the OAuth token is removed later in the run", async () => {
    // The verdict is memoized: a token deleted after `create-container`
    // does not send a replay down the credentials failure exit, which would
    // fail a task that has already moved on and tear down its worktree.
    const { store, current } = statefulCodingStore(approvedTask(), localRepo());
    const backend = countingBackend({ execute: EXECUTE_EVENTS });
    const secretsStore = mock<SecretsStore>();
    secretsStore.getSecret.mockResolvedValue(undefined);
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend, secretsStore }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [approvedEvent],
      steps: [
        { id: "try-resume", handler: () => null },
        { id: "check-credentials", handler: () => ({ kind: "present" }) },
        {
          id: "create-container",
          handler: () => ({
            type: "local-docker",
            taskId: FIXTURE_TASK_ID,
            containerRowId: "row-1",
            dockerId: "docker-1",
          }),
        },
        {
          id: "execute-cli",
          handler: () => ({ kind: "completed", usage: { inputTokens: 100, outputTokens: 20 } }),
        },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "pending_verify" });
    expect(current().status).toBe("pending_verify");
    expect(current().failureReason).toBeNull();
    expect(backend.executeCalls()).toBe(0);
  });

  it("reads an `execute-cli` memo of the errored shape as its failure", async () => {
    const { store, current } = statefulCodingStore(approvedTask(), localRepo());
    const backend = countingBackend({ execute: EXECUTE_EVENTS });
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({
      function: fn,
      events: [approvedEvent],
      steps: [
        { id: "set-status-executing", handler: () => ({ kind: "transitioned" }) },
        { id: "try-resume", handler: () => null },
        {
          id: "execute-cli",
          handler: () => ({
            kind: "errored",
            failure: { reason: "cli_exit_error", detail: "claude exit code 3" },
          }),
        },
      ],
    });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({
      status: "failed",
      failure: { reason: "cli_exit_error", detail: "claude exit code 3" },
    });
    expect(current().failureReason).toBe("cli_exit_error");
    expect(backend.executeCalls()).toBe(0);
  });

  it("still skips a duplicate event, because the conditional UPDATE matches no row", async () => {
    // Same shape as above except the row is already terminal — what a
    // genuinely duplicate `plan-approved` event finds.
    const { store, current } = statefulCodingStore(
      approvedTask({ status: "pr_open" }),
      localRepo(),
    );
    const backend = countingBackend({ execute: EXECUTE_EVENTS });
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const engine = new InngestTestEngine({ function: fn, events: [approvedEvent] });
    const { result, error } = await engine.execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "skipped" });
    expect(backend.executeCalls()).toBe(0);
    expect(current().status).toBe("pr_open");
  });
});

describe("coding-task-execute — a skills-repo fix pass", () => {
  const RUN_ID = "execute-run-1";
  const pinRunId: NonNullable<InngestTestEngine.Options["transformCtx"]> = (ctx) => ({
    ...mockCtx(ctx),
    runId: RUN_ID,
  });
  const FINDINGS = ["ruff: skills/echo/skill.py:1:1: E501 Line too long"];

  /** A task a verify run handed back at pass `fixPass - 1`, after the usage recorded so far. */
  const handedBack = (fixPass: number, overrides: Partial<CodingTaskRow> = {}): CodingTaskRow =>
    codingTaskRow({
      status: "pending_fix",
      presubmitFixPasses: fixPass,
      planApprovedAt: new Date("2026-08-20T00:01:00Z"),
      sessionId: "sess-AAA",
      plan: "## Plan\n1. Do X\n",
      worktreeAssignment: {
        type: "host-path",
        branch: "cogmo/abc",
        worktreePath: join(baseDir, "worktrees", "cogmo", "abc"),
      },
      resourceUsage: { tokens_input: 30_000, tokens_output: 5_000, cost_usd: 0.5 },
      presubmitVerdict: {
        kind: "refused",
        sha: "c".repeat(40),
        findings: FINDINGS,
        runId: "verify-run-1",
        fixPass: fixPass - 1,
        checkedAt: "2026-08-20T00:02:00.000Z",
        releaseVersion: "dev",
      },
      ...overrides,
    });

  const refusedEvent = (fixPass: number) => ({
    name: "coding/task/presubmit-refused",
    data: { taskId: FIXTURE_TASK_ID, fixPass },
  });

  const FIX_EVENTS: CodingEvent[] = [
    { kind: "session_started", sessionId: "sess-FIX" },
    { kind: "text_delta", text: "Shortening the line\n" },
    {
      kind: "complete",
      exitCode: 0,
      isError: false,
      usage: { inputTokens: 1_000, outputTokens: 200, costUsd: 0.25 },
    },
  ];

  const CliDoneSchema = z.object({
    payload: z.object({ name: z.string(), data: z.unknown(), id: z.string() }),
  });
  const cliDoneSent = () =>
    sendSpy.mock.calls
      .map(([arg]) => CliDoneSchema.safeParse(arg))
      .flatMap((parsed) => (parsed.success ? [parsed.data.payload] : []))
      .filter((event) => event.name === "coding/task/cli-done");

  it.each([1, 2])(
    "fix pass %i runs a fresh session in a fresh sandbox, adds its usage and hands off under its pass",
    async (fixPass) => {
      const { store, current } = statefulCodingStore(handedBack(fixPass), localRepo());
      const backend = countingBackend({ fix: FIX_EVENTS });
      const sandbox = fakeCodingSandbox();
      sandbox.setResumable(true);
      const fn = createCodingExecuteOrchestrator(
        makeDeps({ store, backend: backend.backend, sandbox: sandbox.sandbox }),
        inngest,
        inngest,
      );

      const { result, error } = await new InngestTestEngine({
        function: fn,
        events: [refusedEvent(fixPass)],
        transformCtx: pinRunId,
      }).execute();

      expect(error).toBeUndefined();
      expect(result).toEqual({ status: "pending_verify" });
      expect(current()).toMatchObject({
        status: "pending_verify",
        claimedByRunId: RUN_ID,
        presubmitFixPasses: fixPass,
      });
      expect(current().resourceUsage).toMatchObject({
        tokens_input: 31_000,
        tokens_output: 5_200,
        cost_usd: 0.75,
        counted_fix_pass: fixPass,
      });
      expect(store.addTaskResourceUsage).toHaveBeenCalledWith(
        expect.anything(),
        FIXTURE_TASK_ID,
        { tokens_input: 1_000, tokens_output: 200, cost_usd: 0.25 },
        fixPass,
      );
      expect(backend.executeCalls()).toBe(0);
      expect(backend.fixCalls()).toEqual([{ findings: FINDINGS, tokenBudgetLeft: 65_000 }]);
      // A live sandbox is never resumed: the fix pass creates its own.
      expect(sandbox.sandbox.tryResumeByTaskId).not.toHaveBeenCalled();
      expect(sandbox.sandbox.create).toHaveBeenCalledTimes(1);
      expect(cliDoneSent()).toEqual([
        {
          name: "coding/task/cli-done",
          data: { taskId: FIXTURE_TASK_ID, fixPass },
          id: `cli-done-${FIXTURE_TASK_ID}-f${fixPass}`,
        },
      ]);
    },
  );

  it("the approved plan's run hands off under pass 0's id, with no pass in the event", async () => {
    const { store } = statefulCodingStore(
      handedBack(1, { status: "awaiting_approval", presubmitFixPasses: 0, presubmitVerdict: null }),
      localRepo(),
    );
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: countingBackend({ execute: EXECUTE_EVENTS }).backend }),
      inngest,
      inngest,
    );

    const { error } = await new InngestTestEngine({
      function: fn,
      events: [
        {
          name: "coding/task/plan-approved",
          data: { taskId: FIXTURE_TASK_ID, approvedAt: "2026-08-20T00:01:00.000Z" },
        },
      ],
    }).execute();

    expect(error).toBeUndefined();
    expect(cliDoneSent()).toEqual([
      {
        name: "coding/task/cli-done",
        data: { taskId: FIXTURE_TASK_ID },
        id: `cli-done-${FIXTURE_TASK_ID}`,
      },
    ]);
  });

  it("a trigger from an earlier pass loses its claim before any failure machinery", async () => {
    // Pass 1's trigger, redelivered once pass 2 is owed.
    const { store, current } = statefulCodingStore(handedBack(2), localRepo());
    const backend = countingBackend({ fix: FIX_EVENTS });
    const sandbox = fakeCodingSandbox();
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend, sandbox: sandbox.sandbox }),
      inngest,
      inngest,
    );

    const { result, error } = await new InngestTestEngine({
      function: fn,
      events: [refusedEvent(1)],
      transformCtx: pinRunId,
    }).execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "skipped" });
    expect(current()).toMatchObject({ status: "pending_fix", claimedByRunId: null });
    expect(backend.fixCalls()).toEqual([]);
    expect(sandbox.sandbox.create).not.toHaveBeenCalled();
    expect(store.failTaskIfNonTerminal).not.toHaveBeenCalled();
  });

  it("`stale` at `executing` under its own run id is `claim-fix-pass`'s own commit: the run carries on", async () => {
    const { store, current } = statefulCodingStore(
      handedBack(1, { status: "executing", claimedByRunId: RUN_ID }),
      localRepo(),
    );
    const backend = countingBackend({ fix: FIX_EVENTS });
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const { result, error } = await new InngestTestEngine({
      function: fn,
      events: [refusedEvent(1)],
      transformCtx: pinRunId,
    }).execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "pending_verify" });
    expect(current().status).toBe("pending_verify");
    expect(backend.fixCalls()).toHaveLength(1);
  });

  it("a plan-approved trigger at pending_fix loses the approval claim, as an older build's run of the fix-pass trigger does", async () => {
    const { store, current } = statefulCodingStore(handedBack(1), localRepo());
    const backend = countingBackend({ execute: EXECUTE_EVENTS, fix: FIX_EVENTS });
    const fn = createCodingExecuteOrchestrator(
      makeDeps({ store, backend: backend.backend }),
      inngest,
      inngest,
    );

    const { result, error } = await new InngestTestEngine({
      function: fn,
      events: [
        {
          name: "coding/task/plan-approved",
          data: { taskId: FIXTURE_TASK_ID, approvedAt: "2026-08-20T00:01:00.000Z" },
        },
      ],
      transformCtx: pinRunId,
    }).execute();

    expect(error).toBeUndefined();
    expect(result).toEqual({ status: "skipped" });
    expect(current()).toMatchObject({ status: "pending_fix", claimedByRunId: null });
    expect(backend.executeCalls()).toBe(0);
    expect(backend.fixCalls()).toEqual([]);
  });
});
