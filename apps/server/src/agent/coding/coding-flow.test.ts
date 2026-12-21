import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ok } from "neverthrow";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import {
  type ExecStreamingHandle,
  type LocalDockerSessionState,
  LocalDockerSessionStateSchema,
  type SandboxClient,
  type SandboxSession,
} from "../../sandbox/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { codingAuthSecrets, parkCodingTaskAt } from "../../test/coding-fixtures.js";
import { mockAgentStore, mockTransportStore } from "../../test/factories.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DirectAppendQueue } from "../../transport/direct/append-queue.js";
import { DirectReplySignal } from "../../transport/direct/reply-signal.js";
import { createTransport } from "../../transport/transport.js";
import { DrizzleAgentStore } from "../store/index.js";
import { allocateTaskWorktree } from "./allocate-task-worktree.js";
import type { CodingBackend, CodingEvent } from "./backend.js";
import { checkExecutable } from "./check-executable.js";
import { checkTaskCredentials } from "./check-task-credentials.js";
import { claimCodingTask } from "./claim-coding-task.js";
import { createTaskSandbox } from "./create-task-sandbox.js";
import { ensureTaskImage } from "./ensure-task-image.js";
import { handOffToVerify } from "./execute-outcomes.js";
import { runExecuteSession } from "./execute-session.js";
import { findEndedCodingTasks } from "./find-ended-coding-tasks.js";
import { notifyCodingStream } from "./notify-coding-stream.js";
import { type Gate, notifyPlanFinalized, parkPlan } from "./plan-gate-stage.js";
import { runPlanSession } from "./plan-session.js";
import { loadCodingProgressSnapshot } from "./progress-snapshot.js";
import {
  type ExecuteStreamHandle,
  NULL_EXECUTE_STREAM,
  NULL_PLAN_STREAM,
  type PlanStreamHandle,
} from "./progress-stream.js";
import { startCodingProgressSubscriber } from "./progress-subscriber.js";
import { createCodingService } from "./service.js";
import { type CodingRepoRow, DrizzleCodingStore } from "./store/index.js";
import { type CodingStreamEvent, CodingStreamingRegistry } from "./streaming-registry.js";
import { tryResumeTaskSandbox } from "./task-sandbox.js";

/** An attempt whose activity is live: its cancellation never fires. */
const LIVE = new AbortController().signal;

const execFileP = promisify(execFile);

const RESOURCE_LIMITS = { cpus: 0.5, memory_bytes: 256 * 1024 * 1024, pids: 64 };

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleCodingStore;
let sandboxStore: DrizzleSandboxStore;
let agentStore: DrizzleAgentStore;
let baseDir: string;
let repoPath: string;
let instanceId: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleCodingStore();
  sandboxStore = new DrizzleSandboxStore();
  agentStore = new DrizzleAgentStore();

  baseDir = mkdtempSync(join(tmpdir(), "cogmo-flow-test-"));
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
  await truncateAll(db);
  instanceId = (await tx((trx) => sandboxStore.insertInstance(trx, { host: "test", pid: 1 }))).id;
});

/** The one repo every test in this file delegates against. */
async function seedRepo(): Promise<CodingRepoRow> {
  return tx((trx) =>
    store
      .insertRepo(trx, {
        name: "cogmo",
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

/** Real conversation (user → profile → conversation) for the task FK. */
async function seedConversation(): Promise<string> {
  const user = await tx((trx) => agentStore.createUser(trx));
  const profile = await tx((trx) =>
    agentStore
      .createProfile(trx, {
        userId: user.id,
        name: "default",
        basePrompt: "p",
        model: "test-model",
        toolSet: [],
      })
      .then(expectOk),
  );
  const conv = await tx((trx) =>
    agentStore.createConversation(trx, { userId: user.id, profileId: profile.id, isPrivate: true }),
  );
  return conv.id;
}

afterAll(async () => {
  rmSync(baseDir, { recursive: true, force: true });
  await close();
});

/**
 * Backend driver that yields different events for plan vs execute. Both
 * generators capture the orchestrator-supplied container so the test can
 * assert it's the same handle across phases (container reuse).
 */
function flowBackend(args: {
  planEvents: CodingEvent[];
  executeEvents: CodingEvent[];
}): CodingBackend {
  return {
    plan: async function* () {
      for (const ev of args.planEvents) yield ev;
    },
    execute: async function* () {
      for (const ev of args.executeEvents) yield ev;
    },
    fix: async function* () {
      for (const ev of args.executeEvents) yield ev;
    },
  };
}

function fakeSandbox(): {
  sandbox: SandboxClient<LocalDockerSessionState>;
  createCalls: string[];
  stopCalls: string[];
  liveContainerDockerIds: Set<string>;
} {
  const createCalls: string[] = [];
  const stopCalls: string[] = [];
  const liveContainerDockerIds = new Set<string>();
  let lastSessionState: LocalDockerSessionState | null = null;

  const exec = (): ExecStreamingHandle => ({
    stdout: process.stdin,
    stderr: process.stdin,
    exited: Promise.resolve(ok({ exitCode: 0 })),
    wait: async () => ({ exitCode: 0 }),
    dispose: async () => {},
  });

  function makeSession(state: LocalDockerSessionState): SandboxSession<LocalDockerSessionState> {
    return {
      state,
      execStreaming: vi.fn(async () => exec()),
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
      createCalls.push(spec.taskId);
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
      await tx((trx) =>
        sandboxStore.transitionContainerStatus(trx, {
          id: row.id,
          from: "starting",
          to: "running",
          at: new Date(),
        }),
      );
      liveContainerDockerIds.add(row.dockerId);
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
      // Reuse path: return a session for the most-recently-created live
      // container, mirroring production behaviour.
      if (lastSessionState && liveContainerDockerIds.has(lastSessionState.dockerId)) {
        return makeSession(lastSessionState);
      }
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

  return { sandbox, createCalls, stopCalls, liveContainerDockerIds };
}

const owedEvents = new DrizzleOwedEventStore();
const relay = { wake: vi.fn().mockResolvedValue(undefined) };

/** The event names owed and still pending. */
async function owedNames(): Promise<string[]> {
  const due = await tx((trx) => owedEvents.listDue(trx, { afterId: null, limit: 100 }));
  return due.flatMap((d) => (d.kind === "parsed" ? [d.row.event.name] : []));
}

/**
 * The plan run's activities in `codingPlanWorkflow`'s order, called as use
 * cases: the workflow's own branching is the integration tier's.
 */
async function planTask(
  taskId: string,
  args: {
    sandbox: SandboxClient<LocalDockerSessionState>;
    backend: CodingBackend;
    planStream?: (id: string) => PlanStreamHandle;
  },
): Promise<Gate> {
  const deps = {
    runInTx: tx,
    store,
    owedEvents,
    relay,
    sandbox: args.sandbox,
    backend: args.backend,
    secretsStore: codingAuthSecrets(),
    devbaseImage: "cogmo/devbase:test",
    defaultResourceLimits: RESOURCE_LIMITS,
    taskTtlMs: 60_000,
    worktreesDir: join(baseDir, "worktrees"),
    askpassBaseDir: join(baseDir, "askpass"),
    planStream: args.planStream ?? (() => NULL_PLAN_STREAM),
  };
  const owner = { taskId, token: `coding-task-start-${taskId}@run-test` };
  expect(await claimCodingTask(deps, { ...owner, claim: "plan" })).toEqual({ kind: "owned" });
  expectOk(await checkTaskCredentials(deps, owner));
  const signal = new AbortController().signal;
  expectOk(await allocateTaskWorktree(deps, owner, signal));
  await ensureTaskImage(deps, { taskId }, signal);
  expectOk(await createTaskSandbox(deps, { ...owner, phase: "plan" }, LIVE));
  const bounds = { cancellation: new AbortController().signal, intervalMs: 60_000 };
  expectOk(await runPlanSession(deps, owner, bounds));
  const { gate } = expectOk(await parkPlan(deps, owner));
  await notifyPlanFinalized(deps, { taskId });
  return gate;
}

/**
 * The approved plan's execute run, its activities in `codingExecuteWorkflow`'s
 * order, called as use cases: the plan's container resumed when this process
 * holds it, otherwise one created.
 */
async function executeTask(
  taskId: string,
  args: {
    sandbox: SandboxClient<LocalDockerSessionState>;
    backend: CodingBackend;
    executeStream?: (id: string) => ExecuteStreamHandle;
  },
): Promise<void> {
  const deps = {
    runInTx: tx,
    store,
    owedEvents,
    relay,
    sandbox: args.sandbox,
    backend: args.backend,
    secretsStore: codingAuthSecrets(),
    devbaseImage: "cogmo/devbase:test",
    defaultResourceLimits: RESOURCE_LIMITS,
    taskTtlMs: 60_000,
    worktreesDir: join(baseDir, "worktrees"),
    askpassBaseDir: join(baseDir, "askpass"),
    planStream: () => NULL_PLAN_STREAM,
    executeStream: args.executeStream ?? (() => NULL_EXECUTE_STREAM),
  };
  const owner = { taskId, token: `coding-task-execute:plan-approved-${taskId}@run-test` };
  expect(await claimCodingTask(deps, { ...owner, claim: "execute" })).toEqual({ kind: "owned" });
  const { session } = expectOk(await checkExecutable(deps, { taskId, trigger: "approved" }));
  const resumed = await tryResumeTaskSandbox(deps, { taskId });
  const state =
    resumed ?? expectOk(await createTaskSandbox(deps, { ...owner, phase: "execute" }, LIVE));
  const bounds = { cancellation: new AbortController().signal, intervalMs: 60_000 };
  const { tokens } = expectOk(
    await runExecuteSession(deps, { ...owner, state, session, fixPass: 0 }, bounds),
  );
  expectOk(await handOffToVerify(deps, { ...owner, fixPass: 0 }));
  await notifyCodingStream(deps, { taskId, phase: "execute", notice: "handed_off", tokens });
}

/** A registry that sweeps against the test database, on a timer the test fires. */
function sweptRegistry(): {
  registry: CodingStreamingRegistry;
  sweep: () => Promise<void>;
  /** The tasks each sweep asked the database about, in order. */
  asked: ReadonlyArray<string>[];
} {
  const asked: ReadonlyArray<string>[] = [];
  let tick: (() => Promise<void>) | undefined;
  const registry = CodingStreamingRegistry.create({
    endedTasks: (taskIds) => {
      asked.push(taskIds);
      return findEndedCodingTasks({ runInTx: tx, store }, taskIds);
    },
    sweepIntervalMs: 60_000,
    setInterval: (cb) => {
      tick = cb;
      return "timer";
    },
    clearInterval: () => {},
  });
  return { registry, sweep: () => expectDefined(tick, "sweep timer")(), asked };
}

describe("coding flow — plan → approve → execute → pending_verify", () => {
  it("end-to-end: delegate submits, plan posts, approve fires execute, status reaches pending_verify", async () => {
    // ── Setup ──────────────────────────────────────────────────────────
    await seedRepo();

    const conversationId = await seedConversation();
    const ownerUserId = "user-owner";

    const { sandbox, createCalls, stopCalls, liveContainerDockerIds } = fakeSandbox();
    const { registry, sweep, asked } = sweptRegistry();
    const collected: CodingStreamEvent[] = [];

    // ── Step 1: delegate via Service.coding ────────────────────────────
    // The real service, so the admission check + insert path is exercised;
    // the plan run is driven directly below.
    const service = createCodingService(
      { runInTx: tx, codingStore: store, owedEvents, relay, sandboxAvailable: true },
      conversationId,
    );

    const submitResult = await service.delegate({
      goal: "x".repeat(20),
      repoName: "cogmo",
    });
    expect(submitResult.status).toBe("queued");
    if (submitResult.status !== "queued") throw new Error("type guard");
    const taskId = submitResult.taskId;

    // The admission owed the start the plan run consumes.
    expect(await owedNames()).toEqual(["coding/task/start"]);

    // Subscribe the test observer to the registry so we can see what the
    // Telegram subscriber would have rendered.
    registry.subscribe(taskId, (e) => {
      collected.push(e);
    });

    // ── Step 2: the plan run ───────────────────────────────────────────
    const backend = flowBackend({
      planEvents: [
        { kind: "session_started", sessionId: "sess-from-plan" },
        { kind: "text_delta", text: "## Plan\n" },
        { kind: "text_delta", text: "1. Edit foo.ts\n" },
        { kind: "plan_ready", plan: "## Plan\n1. Edit foo.ts\n" },
        { kind: "complete", exitCode: 0, isError: false },
      ],
      executeEvents: [
        { kind: "session_started", sessionId: "sess-from-plan" },
        { kind: "text_delta", text: "Editing foo.ts...\n" },
        { kind: "tool_call", tool: "Edit", input: { file_path: "foo.ts" } },
        { kind: "tool_result", tool: "Edit", ok: true, summary: "wrote 1 line" },
        {
          kind: "complete",
          exitCode: 0,
          isError: false,
          usage: { inputTokens: 250, outputTokens: 50, costUsd: 0.012 },
        },
      ],
    });

    const gate = await planTask(taskId, {
      sandbox,
      backend,
      planStream: (id) => registry.planStream(id),
    });

    expect(gate).toBe("human_tap");

    const afterPlan = await tx((trx) => store.getTask(trx, taskId));
    expect(afterPlan?.status).toBe("awaiting_approval");
    expect(afterPlan?.sessionId).toBe("sess-from-plan");
    expect(afterPlan?.plan).toBe("## Plan\n1. Edit foo.ts\n");
    expect(afterPlan?.worktreeAssignment).not.toBeNull();
    expect(afterPlan?.containerId).not.toBeNull();
    expect(createCalls).toEqual([taskId]);

    // ── Step 3: approve via Transport.coding (same path as Telegram callback) ──
    // Build a Transport with the right identity wiring. The tapper's
    // platform handle resolves to the conversation owner via mocked
    // resolveUser, so the identity check passes.
    const transport = createTransport({
      channelId: "ch-1",
      directReplySignal: new DirectReplySignal(),
      directAppendQueue: new DirectAppendQueue(),
      defaultUserId: ownerUserId,
      defaultProfileId: "profile-1",
      runInTx: tx,
      transportStore: mockTransportStore({
        resolveUser: vi.fn().mockResolvedValue({ userId: ownerUserId }),
      }),
      agentStore: mockAgentStore({
        getConversation: vi.fn().mockResolvedValue({
          id: conversationId,
          userId: ownerUserId,
          profileId: "p",
          isPrivate: true,
        }),
      }),
      codingStore: store,
      inngest: { send: vi.fn() } as any,
      owedEvents,
      owedRelay: relay,
      attachments: {} as any,
      idleTimeoutMs: 0,
    });

    const approveResult = await transport.coding.approvePlan(taskId, "owner-tg-id");
    expect(approveResult.isOk()).toBe(true);
    // The tap owes the execute run's trigger with its stamp.
    expect(await owedNames()).toEqual(["coding/task/start", "coding/task/plan-approved"]);

    const afterApprove = await tx((trx) => store.getTask(trx, taskId));
    expect(afterApprove?.planApprovedAt).toBeInstanceOf(Date);
    expect(afterApprove?.status).toBe("awaiting_approval"); // unchanged until execute starts

    // ── Step 4: the execute run (would be started by the event) ─────────
    // The plan's container is still this process's, so the resume path
    // runs: no second create.
    await executeTask(taskId, {
      sandbox,
      backend,
      executeStream: (id) => registry.executeStream(id),
    });

    const afterExecute = await tx((trx) => store.getTask(trx, taskId));
    expect(afterExecute?.status).toBe("pending_verify");
    expect(afterExecute?.resourceUsage).toEqual({
      tokens_input: 250,
      tokens_output: 50,
      cost_usd: 0.012,
    });

    // Container reused, not recreated. Removed before the plan's create, and at the hand-off.
    expect(createCalls).toEqual([taskId]); // no second create
    expect(stopCalls).toEqual([taskId, taskId]);
    expect(await owedNames()).toEqual([
      "coding/task/start",
      "coding/task/plan-approved",
      "coding/task/cli-done",
    ]);
    expect(liveContainerDockerIds.size).toBe(1);

    // ── Step 5: registry produced the expected event sequence ──────────
    const kinds = collected.map((e) => e.kind);
    // Plan phase: text deltas + plan_finalized
    expect(kinds).toContain("text");
    expect(kinds).toContain("plan_finalized");
    // Execute phase: started + text + tool_call + tool_result + complete
    expect(kinds).toContain("execute_started");
    expect(kinds).toContain("tool_call");
    expect(kinds).toContain("tool_result");
    expect(kinds).toContain("execute_complete");

    // The execute_complete event carried tokens — what 2.0g's subscriber
    // surfaces as the final status line.
    const completeEvent = collected.find((e) => e.kind === "execute_complete");
    expect(completeEvent).toMatchObject({
      kind: "execute_complete",
      ok: true,
      tokens: { input: 250, output: 50 },
    });

    // Execute ended the stream, so the registry holds nothing for a sweep to ask about.
    await sweep();
    expect(asked).toEqual([]);
  });

  it("automated trigger: plan clears the gate in-run, execute reaches pending_verify with no human tap", async () => {
    // `coding/task/plan-approved` is the sole trigger of the execute
    // orchestrator, and an `evolution` task has no conversation, no
    // Telegram keyboard and nobody to tap Approve. The plan run therefore
    // has to clear the gate itself; if it doesn't, the task finishes
    // planning and stalls with no CLI ever resuming it.
    const repo = await seedRepo();
    const task = await tx((trx) =>
      store.insertTask(trx, {
        repoId: repo.id,
        goal: "update CLAUDE.md with the lesson from task X",
        triggerSource: "evolution",
        triggerRef: "evo-1",
        backend: "claude",
      }),
    );

    const { sandbox, createCalls } = fakeSandbox();
    const backend = flowBackend({
      planEvents: [
        { kind: "session_started", sessionId: "sess-evo" },
        { kind: "plan_ready", plan: "## Plan\n1. Edit CLAUDE.md\n" },
        { kind: "complete", exitCode: 0, isError: false },
      ],
      executeEvents: [
        { kind: "session_started", sessionId: "sess-evo" },
        { kind: "tool_result", tool: "Edit", ok: true, summary: "wrote 1 line" },
        { kind: "complete", exitCode: 0, isError: false },
      ],
    });
    expect(await planTask(task.id, { sandbox, backend })).toBe("no_interactive_gate");

    const afterPlan = await tx((trx) => store.getTask(trx, task.id));
    expect(afterPlan?.status).toBe("awaiting_approval");
    expect(afterPlan?.planApprovedAt).toBeInstanceOf(Date);
    // The gate's plan-approved is owed with the park.
    expect(await owedNames()).toEqual(["coding/task/plan-approved"]);

    // Straight into execute on that event — no Transport.approvePlan call,
    // because no human is in this loop.
    await executeTask(task.id, { sandbox, backend });
    expect((await tx((trx) => store.getTask(trx, task.id)))?.status).toBe("pending_verify");
    expect(createCalls).toEqual([task.id]); // one container, reused across phases
  });

  it("approve from a different user is rejected; task stays awaiting_approval, no event emitted", async () => {
    const repo = await seedRepo();

    const conversationId = await seedConversation();
    const task = await tx((trx) =>
      store.insertTask(trx, {
        repoId: repo.id,
        conversationId,
        goal: "g",
        triggerSource: "user",
        backend: "claude",
      }),
    );
    await parkCodingTaskAt(tx, store, task.id, "awaiting_approval");

    const transport = createTransport({
      channelId: "ch-1",
      directReplySignal: new DirectReplySignal(),
      directAppendQueue: new DirectAppendQueue(),
      defaultUserId: "owner",
      defaultProfileId: "p",
      runInTx: tx,
      transportStore: mockTransportStore({
        resolveUser: vi.fn().mockResolvedValue({ userId: "different-user" }),
      }),
      agentStore: mockAgentStore({
        getConversation: vi.fn().mockResolvedValue({
          id: conversationId,
          userId: "owner",
          profileId: "p",
          isPrivate: true,
        }),
      }),
      codingStore: store,
      inngest: { send: vi.fn() } as any,
      owedEvents,
      owedRelay: relay,
      attachments: {} as any,
      idleTimeoutMs: 0,
    });

    const result = await transport.coding.approvePlan(task.id, "stranger-tg-id");
    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(await owedNames()).toEqual([]);

    const reloaded = await tx((trx) => store.getTask(trx, task.id));
    expect(reloaded?.planApprovedAt).toBeNull();
    expect(reloaded?.status).toBe("awaiting_approval");
  });

  it("startCodingProgressSubscriber renders the plan + execute message lifecycle from the same registry", async () => {
    const { registry } = sweptRegistry();
    const sent: { text: string; replyMarkup?: unknown }[] = [];
    const edits: { text: string; replyMarkup?: unknown }[] = [];
    const taskId = "019d0000-0000-7000-8000-000000000003";

    startCodingProgressSubscriber({
      taskId,
      chatId: 100,
      snapshot: async () => ({
        goal: "ship the slice",
        status: "planning",
        plan: null,
        planApproved: false,
        failure: null,
      }),
      bot: {
        sendMessage: vi.fn(async (_, text, opts) => {
          sent.push({
            text,
            ...(opts?.reply_markup && { replyMarkup: opts.reply_markup }),
          });
          return { message_id: 7 };
        }),
        editMessageText: vi.fn(async (_chat, _msg, text, opts) => {
          edits.push({
            text,
            ...(opts?.reply_markup && { replyMarkup: opts.reply_markup }),
          });
          return {};
        }),
      },
      registry,
      editIntervalMs: 0,
    });

    // Drive the handles the orchestrators publish through.
    const plan = registry.planStream(taskId);
    const execute = registry.executeStream(taskId);
    await plan.appendText("drafting...");
    await tick();
    await plan.finalize("## Plan\nedit foo");
    await tick();
    await execute.started();
    await tick();
    await execute.toolCall("Edit");
    await tick();
    await execute.complete(true, { input: 100, output: 20 });
    await tick();

    expect(sent).toHaveLength(1); // single message, edited in place from then on
    const final = edits.at(-1);
    expect(final?.text).toContain("Execute done");
    expect(final?.text).toContain("120 tokens");
    // The plan_finalized edit attached the keyboard.
    expect(edits.some((e) => Boolean(e.replyMarkup))).toBe(true);
  });

  it("a plan revised at the gate: the sweep releases its stream once the task is cancelled", async () => {
    // Revise and Cancel end the task at `awaiting_approval`, after the plan
    // run has returned, so no stream event says the task ended.
    const repo = await seedRepo();
    const conversationId = await seedConversation();
    const task = await tx((trx) =>
      store.insertTask(trx, {
        repoId: repo.id,
        conversationId,
        goal: "g".repeat(20),
        triggerSource: "user",
        backend: "claude",
      }),
    );

    const { registry, sweep, asked } = sweptRegistry();
    const bot = {
      sendMessage: vi.fn(async () => ({ message_id: 7 })),
      editMessageText: vi.fn(async () => ({})),
    };
    startCodingProgressSubscriber({
      taskId: task.id,
      chatId: 100,
      snapshot: () => loadCodingProgressSnapshot({ runInTx: tx, store }, task.id),
      bot,
      registry,
      editIntervalMs: 0,
    });

    const { sandbox } = fakeSandbox();
    const gate = await planTask(task.id, {
      sandbox,
      backend: flowBackend({
        planEvents: [
          { kind: "session_started", sessionId: "sess-revise" },
          { kind: "plan_ready", plan: "## Plan\n1. Edit foo.ts\n" },
          { kind: "complete", exitCode: 0, isError: false },
        ],
        executeEvents: [],
      }),
      planStream: (id) => registry.planStream(id),
    });
    expect(gate).toBe("human_tap");
    await tick();
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);

    // Awaiting approval: the stream stays for the execute phase.
    await sweep();
    await sweep();
    await tx((trx) => store.cancelTaskIfActive(trx, task.id, "user_requested_revisions"));
    // Found cancelled twice, then released: the fifth sweep has nothing to ask.
    await sweep();
    await sweep();
    await sweep();
    expect(asked).toEqual([[task.id], [task.id], [task.id], [task.id]]);

    await registry.executeStream(task.id).started();
    await tick();
    expect(bot.sendMessage).toHaveBeenCalledTimes(1);
    expect(bot.editMessageText).not.toHaveBeenCalled();
  });
});

function tick(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}
