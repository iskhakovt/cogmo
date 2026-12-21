/**
 * Fixtures for the coding-orchestrator replay tests.
 *
 * The store fake is the interesting piece: its reads observe its own writes.
 * That is what lets these tests see the hazard they exist for — a re-invoked
 * body's `getTask` returns the status the run itself committed one boundary
 * earlier, so a guard built on it self-invalidates. A stateless
 * `mockResolvedValue` would hide that entirely.
 */

import { PassThrough, type Readable, type Writable } from "node:stream";
import { eq } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { match, P } from "ts-pattern";
import { vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import { CLAUDE_CODE_OAUTH_TOKEN_SECRET } from "../agent/coding/auth.js";
import type { PresubmitDeps } from "../agent/coding/presubmit-stage.js";
import {
  type CodingRepoRow,
  type CodingStore,
  type CodingTaskForwardStatus,
  type CodingTaskRow,
  type CodingTaskStatus,
  isTerminalCodingTaskStatus,
  type TaskLeftRow,
} from "../agent/coding/store/index.js";
import { codingTasks } from "../agent/coding/store/schema.js";
import type { PresubmitVerdict, PrMetadata, WorktreeAssignment } from "../agent/coding/types.js";
import type { Transactor } from "../db/index.js";
import { type ExecBackend, runExec } from "../sandbox/exec-run.js";
import {
  type ExecFailure,
  type ExecOptions,
  type ExecStreamingHandle,
  type LocalDockerSessionState,
  LocalDockerSessionStateSchema,
  type SandboxClient,
  type SandboxSession,
  unwrapExit,
} from "../sandbox/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { expectOk } from "./assertions.js";

export const FIXTURE_TASK_ID = "01a02000-0000-7000-8000-00000000ta5c";
export const FIXTURE_REPO_ID = "01a02000-0000-7000-8000-000000007e90";

const FIXTURE_EPOCH = new Date("2026-08-20T00:00:00Z");

export function codingRepoRow(overrides: Partial<CodingRepoRow> = {}): CodingRepoRow {
  return {
    id: FIXTURE_REPO_ID,
    name: "cogmo",
    localPath: "/tmp/repo",
    defaultBranch: "main",
    remoteUrl: "https://github.com/user/cogmo.git",
    devcontainer: null,
    allowedBackends: ["claude"],
    verifyCommand: "pnpm test",
    taskTokenBudget: 100_000,
    taskWallTimeSeconds: 600,
    maxConcurrentTasks: 1,
    identityName: "default",
    verifyTimeoutSeconds: 600,
    createdAt: FIXTURE_EPOCH,
    ...overrides,
  };
}

export function codingTaskRow(overrides: Partial<CodingTaskRow> = {}): CodingTaskRow {
  return {
    id: FIXTURE_TASK_ID,
    repoId: FIXTURE_REPO_ID,
    conversationId: null,
    goal: "do a thing",
    triggerSource: "user",
    triggerRef: null,
    backend: "claude",
    worktreeAssignment: null,
    sessionId: null,
    containerId: null,
    plan: null,
    planApprovedAt: null,
    prMetadata: null,
    status: "queued",
    failureReason: null,
    failureDetail: null,
    resourceUsage: null,
    idempotencyKey: null,
    claimedByRunId: null,
    presubmitVerdict: null,
    presubmitFixPasses: 0,
    createdAt: FIXTURE_EPOCH,
    ...overrides,
  };
}

export interface StatefulCodingStore {
  store: CodingStore;
  /** The task row as the fake's own writes have left it. */
  current: () => CodingTaskRow;
}

export const FIXTURE_OAUTH_TOKEN = "sk-test-oauth";

/**
 * Secrets store holding only the Claude Code subscription token: enough for
 * an orchestrator to create a sandbox, with no GitHub identity behind it.
 */
export function codingAuthSecrets(): MockProxy<SecretsStore> {
  const secrets = mock<SecretsStore>();
  secrets.getSecret.mockImplementation(async (_tx, name) =>
    name === CLAUDE_CODE_OAUTH_TOKEN_SECRET ? FIXTURE_OAUTH_TOKEN : undefined,
  );
  return secrets;
}

/**
 * `CodingStore` whose task-row reads reflect its own writes — every lifecycle
 * method the three orchestrators call, not just the ones a current assertion
 * reads. A silently dropped write leaves `current()` reporting a stale null,
 * so a later test asserting on that field would pass against an orchestrator
 * that never wrote it. Everything else stays the `mock<CodingStore>()`
 * auto-mock.
 */
export function statefulCodingStore(
  initialTask: CodingTaskRow,
  repo: CodingRepoRow = codingRepoRow(),
): StatefulCodingStore {
  let task = initialTask;
  const store = mock<CodingStore>();
  store.getTask.mockImplementation(async () => task);
  store.getRepoById.mockImplementation(async () => repo);
  store.transitionTaskStatus.mockImplementation(async (_tx, _id, from, to, opts = {}) => {
    // Mirrors the real store, including the claim's adoption arm: a row
    // already at the target with no claimant is bound to this run. Without
    // that here, a replay test would see the caller's tolerance path rather
    // than the transition's, which is where production resolves it.
    const { claim: claimedByRunId, fixPasses, claimant } = opts;
    const adoptable =
      claimedByRunId !== undefined && task.status === to && task.claimedByRunId === null;
    const atPass = fixPasses === undefined || task.presubmitFixPasses === fixPasses;
    const owned = claimant === undefined || task.claimedByRunId === claimant;
    if ((task.status !== from && !adoptable) || !atPass || !owned) {
      return { kind: "stale", status: task.status, claimedByRunId: task.claimedByRunId };
    }
    task = { ...task, status: to, ...(claimedByRunId !== undefined && { claimedByRunId }) };
    return { kind: "transitioned" };
  });
  store.transitionTaskPendingFix.mockImplementation(async (_tx, _id, { runId, fixPass }) => {
    const verdict = task.presubmitVerdict;
    const owed =
      task.status === "verifying" &&
      task.presubmitFixPasses === fixPass &&
      verdict?.kind === "refused" &&
      verdict.runId === runId &&
      verdict.fixPass === fixPass;
    if (!owed) {
      return {
        kind: "stale",
        status: task.status,
        fixPasses: task.presubmitFixPasses,
        failureReason: task.failureReason,
      };
    }
    task = { ...task, status: "pending_fix", presubmitFixPasses: fixPass + 1 };
    return { kind: "transitioned" };
  });
  store.failTaskIfNonTerminal.mockImplementation(async (_tx, _id, failure) => {
    if (isTerminalCodingTaskStatus(task.status)) {
      return { kind: "already_terminal", status: task.status };
    }
    task = {
      ...task,
      status: "failed",
      failureReason: failure.reason,
      // The real store writes an empty detail as null (`failureColumns`).
      failureDetail: failure.detail === "" ? null : failure.detail,
    };
    return { kind: "failed" };
  });
  store.failTaskFromStatus.mockImplementation(async (_tx, _id, from, failure) => {
    if (task.status !== from) {
      return { kind: "stale", status: task.status, failureReason: task.failureReason };
    }
    task = {
      ...task,
      status: "failed",
      failureReason: failure.reason,
      failureDetail: failure.detail === "" ? null : failure.detail,
    };
    return { kind: "failed" };
  });
  store.setTaskWorktreeAssignment.mockImplementation(async (_tx, _id, assignment) => {
    task = { ...task, worktreeAssignment: assignment };
  });
  store.setTaskSessionId.mockImplementation(async (_tx, _id, sessionId) => {
    task = { ...task, sessionId };
  });
  store.setTaskPlan.mockImplementation(async (_tx, _id, plan) => {
    task = { ...task, plan };
  });
  store.setTaskPrMetadata.mockImplementation(async (_tx, _id, metadata) => {
    task = { ...task, prMetadata: metadata };
  });
  store.setTaskPresubmitVerdict.mockImplementation(async (_tx, _id, verdict) => {
    if (task.status !== "verifying") return { kind: "left", status: task.status };
    task = { ...task, presubmitVerdict: verdict };
    return { kind: "recorded" };
  });
  store.setTaskContainerId.mockImplementation(async (_tx, _id, containerId) => {
    task = { ...task, containerId };
  });
  /** Where the task went for a token that doesn't own it, as the real store reports it. */
  const leftFor = (token: string): TaskLeftRow | null => {
    const live = ["planning", "executing", "verifying", "pushed"].includes(task.status);
    if (live && task.claimedByRunId === token) return null;
    const via = isTerminalCodingTaskStatus(task.status) ? "ended" : "moved";
    return { kind: "left", via, status: task.status };
  };
  store.setTaskResourceUsage.mockImplementation(async (_tx, _id, token, usage) => {
    const left = leftFor(token);
    if (left !== null) return left;
    // The real store merges into the existing blob rather than replacing it.
    task = { ...task, resourceUsage: { ...(task.resourceUsage ?? {}), ...usage } };
    return { kind: "written" };
  });
  store.addTaskResourceUsage.mockImplementation(async (_tx, _id, token, usage, fixPass) => {
    const left = leftFor(token);
    if (left !== null) return left;
    const prior = task.resourceUsage ?? {};
    if ((prior.counted_fix_pass ?? 0) >= fixPass) return { kind: "already_counted" };
    const sum = (key: keyof typeof usage) => {
      const added = usage[key];
      return added === undefined ? {} : { [key]: (prior[key] ?? 0) + added };
    };
    task = {
      ...task,
      resourceUsage: {
        ...prior,
        ...sum("tokens_input"),
        ...sum("tokens_output"),
        ...sum("cost_usd"),
        counted_fix_pass: fixPass,
      },
    };
    return { kind: "added" };
  });
  store.setTaskSandboxDeletedAt.mockImplementation(async (_tx, _id, claimant, deletedAt) => {
    // Real store gates on the claimant, a sandbox block existing AND
    // `deleted_at` being unset, which makes the stamp idempotent under
    // replay. Mirroring them keeps "deleted_at without created_at"
    // unrepresentable and stops a stamp passing here that the real store
    // would ignore.
    const sandbox = task.resourceUsage?.sandbox;
    if (task.claimedByRunId !== claimant || !sandbox || sandbox.deleted_at) return;
    task = {
      ...task,
      resourceUsage: { ...task.resourceUsage, sandbox: { ...sandbox, deleted_at: deletedAt } },
    };
  });
  store.getCodingAutoapproveModeForTask.mockResolvedValue("off");
  store.approvePlanIfPending.mockImplementation(async (_tx, _id, approvedAt) => {
    // Left as an auto-mock this returns undefined, and the orchestrator's
    // `approveResult.kind` read then falls silently into its skipped branch —
    // an auto-approve test would assert nothing.
    if (task.status !== "awaiting_approval") return { kind: "not_pending", status: task.status };
    if (task.planApprovedAt) return { kind: "already_approved", approvedAt: task.planApprovedAt };
    task = { ...task, planApprovedAt: approvedAt };
    return { kind: "approved", conversationId: task.conversationId };
  });
  return { store, current: () => task };
}

export interface FakeExecScript {
  stdin?: Writable;
  /** Text is written and the stream ended at once; a stream is the caller's to drive. */
  stdout?: string | Readable;
  stderr?: string | Readable;
  /** The outcome; defaults to an exit with `exitCode` (0), or `transportError`'s failure. */
  exited?: ExecStreamingHandle["exited"];
  exitCode?: number;
  /** The transport fails: text streams fail with this error once written, and so does the exec. */
  transportError?: Error;
  dispose?: () => Promise<void>;
}

/** A scripted exec handle whose `wait()` is `exited` unwrapped, as on a real one. */
export function fakeExecHandle(script: FakeExecScript): ExecStreamingHandle {
  const { transportError } = script;
  const exited =
    script.exited ??
    Promise.resolve(
      transportError
        ? err({ kind: "transport_failed" as const, error: transportError })
        : ok({ exitCode: script.exitCode ?? 0 }),
    );
  return {
    ...(script.stdin !== undefined && { stdin: script.stdin }),
    stdout: scriptedStream(script.stdout, transportError),
    stderr: scriptedStream(script.stderr, transportError),
    exited,
    wait: () => exited.then(unwrapExit),
    dispose: script.dispose ?? (async () => {}),
  };
}

/**
 * Every way an exec settles without an exit code other than a disposal, as
 * the handle's `exited` carries it once both output streams have ended.
 */
export const SETTLED_EXEC_FAILURES: ReadonlyArray<Exclude<ExecFailure, { kind: "disposed" }>> = [
  { kind: "timed_out", deadline: "total", timeoutMs: 60_000 },
  { kind: "transport_failed", error: new Error("exit code fetch failed") },
  { kind: "no_exit_code", reason: "the backend reported no exit code" },
];

/**
 * A command on the real exec lifecycle (`runExec`) that writes `stdout`, then
 * exits with `exit`, or with `"never"` runs until its exec settles: an aborted
 * `opts.signal`, `dispose()` or `opts.timeoutMs` settles it as a backend's
 * would, and an already-aborted signal rejects the start. `stdin`, when
 * attached, is a sink.
 */
export function lifecycleExec(
  opts: ExecOptions,
  script: { stdout: string; exit: number | "never" },
): Promise<ExecStreamingHandle> {
  const { stdout, exit } = script;
  const backend: ExecBackend = {
    buffersStdin: false,
    logFields: { fake: "lifecycle" },
    start: async (sink) => {
      if (stdout) sink.output("stdout", Buffer.from(stdout));
      if (exit !== "never") setImmediate(() => sink.ended());
      return opts.attachStdin === true ? { stdin: new PassThrough() } : {};
    },
    fetchExit: async () => (exit === "never" ? err("the command never exits") : ok(exit)),
    teardown: async () => {},
  };
  return runExec(backend, opts);
}

function scriptedStream(content: string | Readable | undefined, failure?: Error): Readable {
  if (content !== undefined && typeof content !== "string") return content;
  const stream = new PassThrough();
  if (content) stream.write(content);
  if (failure) stream.destroy(failure);
  else stream.end();
  return stream;
}

export interface FakeCodingSandbox {
  sandbox: SandboxClient<LocalDockerSessionState>;
  /** `deleteByTaskId` call count — the teardown-runs-once invariant reads this. */
  teardownCalls: () => number;
  /** `resume` call count — pins the lazy handle's at-most-once contract. */
  resumeCalls: () => number;
  /**
   * Make `tryResumeByTaskId` report a live container, so the execute
   * orchestrator takes its resume-hit branch. That branch skips
   * `check-credentials`, `persist-container-id` and the sandbox usage stamp,
   * i.e. plans a visibly different step graph, and is the branch a
   * re-delivered `plan-approved` most often takes.
   */
  setResumable: (resumable: boolean) => void;
}

/**
 * Bind-mount `SandboxClient` handing out one reusable session.
 * `execStreaming` is injected so a caller can script git/verify output and
 * count execs.
 */
export function fakeCodingSandbox(
  execStreaming: (cmd: ReadonlyArray<string>) => Promise<ExecStreamingHandle> = async () =>
    fakeExecHandle({}),
): FakeCodingSandbox {
  let teardowns = 0;
  let resumes = 0;
  let resumable = false;
  const state: LocalDockerSessionState = {
    type: "local-docker",
    taskId: FIXTURE_TASK_ID,
    containerRowId: "row-1",
    dockerId: "docker-1",
  };
  const session: SandboxSession<LocalDockerSessionState> = {
    state,
    execStreaming: vi.fn(async (cmd: ReadonlyArray<string>) => execStreaming(cmd)),
    exec: vi.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      wallTimeSeconds: 0,
      truncated: false,
    })),
  };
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
    healthCheck: vi.fn(async () => ({ ok: true as const, runtime: "runc" })),
    reconcileCrashedInstances: vi.fn(async () => ({ orphansReaped: 0 })),
    ensureImagePresent: vi.fn(async () => {}),
    create: vi.fn(async () => session),
    resume: vi.fn(async () => {
      resumes++;
      return session;
    }),
    tryResumeByTaskId: vi.fn(async () => (resumable ? session : null)),
    delete: vi.fn(async () => {}),
    deleteByTaskId: vi.fn(async () => {
      teardowns++;
    }),
    serializeState: (s) => LocalDockerSessionStateSchema.parse(s),
    deserializeState: (payload) => LocalDockerSessionStateSchema.parse(payload),
    shutdown: vi.fn(async () => {}),
  };
  return {
    sandbox,
    teardownCalls: () => teardowns,
    resumeCalls: () => resumes,
    setResumable: (next: boolean) => {
      resumable = next;
    },
  };
}
const FORWARD_STATUSES = [
  "queued",
  "planning",
  "awaiting_approval",
  "executing",
  "pending_verify",
  "verifying",
  "pushed",
  "pr_open",
] as const satisfies ReadonlyArray<CodingTaskForwardStatus>;
const FORWARD_PATH: ReadonlyArray<CodingTaskForwardStatus> = FORWARD_STATUSES;

/** The PR a parked `pr_open` row records. */
export const PARKED_PR_METADATA: PrMetadata = {
  url: "https://github.com/user/cogmo/pull/1",
  number: 1,
  branchSha: "a".repeat(40),
  openedAt: "2026-08-20T00:00:00.000Z",
};

/** Pre-submit deps for a run on another repo than the skills repo, which never reaches them. */
export function idlePresubmitDeps(): PresubmitDeps {
  return {
    skillRunner: mock<PresubmitDeps["skillRunner"]>(),
    skillsRepoPath: "/nonexistent/skills.git",
    releaseVersion: "dev",
  };
}

/** A pre-submit verdict written by the verify run `verify-run-1` at the first pass. */
export const PASSED_PRESUBMIT_VERDICT = {
  runId: "verify-run-1",
  fixPass: 0,
  checkedAt: "2026-08-20T00:01:30.000Z",
  releaseVersion: "dev",
  kind: "passed",
  sha: "b".repeat(40),
  riskTier: "notify",
} as const satisfies PresubmitVerdict;

/** A refusal written by the verify run `verify-run-1` at the first pass. */
export const REFUSED_PRESUBMIT_VERDICT = {
  runId: "verify-run-1",
  fixPass: 0,
  checkedAt: "2026-08-20T00:01:30.000Z",
  releaseVersion: "dev",
  kind: "refused",
  sha: "c".repeat(40),
  findings: ["ruff: skills/echo/skill.py:1:1: E501 Line too long"],
} as const satisfies PresubmitVerdict;

/**
 * Drives a task row from its current status to `status` through the store's
 * own writers, so the row carries the per-state data its CHECKs tie to each
 * status: a plan from `awaiting_approval`, an approval from `executing`, PR
 * metadata at `pr_open`, and at `pending_fix` the first pass granted on
 * {@link REFUSED_PRESUBMIT_VERDICT}. A `failed` row records
 * `unexpected_error`; a `cancelled` row `user_cancelled`. The claim writers
 * are called without a run id, so `claimed_by_run_id` stays null.
 */
export async function parkCodingTaskAt(
  runInTx: Transactor,
  store: CodingStore,
  taskId: string,
  status: CodingTaskStatus,
): Promise<void> {
  const row = await runInTx((tx) => store.getTask(tx, taskId));
  if (!row) throw new Error(`parkCodingTaskAt: task ${taskId} not found`);
  if (isTerminalCodingTaskStatus(row.status)) {
    throw new Error(`parkCodingTaskAt: task ${taskId} is already ${row.status}`);
  }
  const forwardTarget = match(status)
    .with("failed", "cancelled", () => row.status)
    .with("pending_fix", () => "verifying" as const)
    .with(P.union(...FORWARD_STATUSES), (forward) => forward)
    .exhaustive();
  const path = FORWARD_PATH.slice(
    FORWARD_PATH.findIndex((s) => s === row.status) + 1,
    FORWARD_PATH.findIndex((s) => s === forwardTarget) + 1,
  );
  const approve =
    FORWARD_PATH.findIndex((s) => s === forwardTarget) > FORWARD_PATH.indexOf("awaiting_approval");
  let from = row.status;
  for (const to of path) {
    if (to === "awaiting_approval" && row.plan === null) {
      await runInTx((tx) => store.setTaskPlan(tx, taskId, "1. step\n2. step"));
    }
    if (to === "pr_open") {
      await runInTx((tx) => store.setTaskPrMetadata(tx, taskId, PARKED_PR_METADATA));
    }
    const transition = await runInTx((tx) => store.transitionTaskStatus(tx, taskId, from, to));
    if (transition.kind !== "transitioned") {
      throw new Error(`parkCodingTaskAt: ${from} → ${to} read ${transition.kind}`);
    }
    if (to === "awaiting_approval" && approve) {
      await runInTx((tx) => store.approvePlanIfPending(tx, taskId, new Date()));
    }
    from = to;
  }
  await match(status)
    .with("failed", () =>
      runInTx((tx) =>
        store.failTaskIfNonTerminal(tx, taskId, {
          reason: "unexpected_error",
          detail: "parked by the test",
        }),
      ),
    )
    .with("cancelled", () =>
      runInTx((tx) => store.cancelTaskIfActive(tx, taskId, "user_cancelled")),
    )
    .with("pending_fix", () =>
      runInTx(async (tx) => {
        await store.setTaskPresubmitVerdict(tx, taskId, REFUSED_PRESUBMIT_VERDICT);
        const { runId, fixPass } = REFUSED_PRESUBMIT_VERDICT;
        await store.transitionTaskPendingFix(tx, taskId, { runId, fixPass });
      }),
    )
    .with(P.union(...FORWARD_STATUSES), () => Promise.resolve())
    .exhaustive();
}

/**
 * A task in a repo of its own, parked at `status` with `assignment` written at
 * `planning`, where `allocate-worktree` writes it. Written to the column, not
 * through the store, which writes only host-path assignments: a `git-remote`
 * one is a row an earlier release left.
 */
export async function insertCodingTaskAt(
  runInTx: Transactor,
  store: CodingStore,
  status: CodingTaskStatus,
  assignment: WorktreeAssignment,
): Promise<string> {
  const repo = await runInTx((tx) =>
    store
      .insertRepo(tx, {
        name: `fixture-${crypto.randomUUID()}`,
        localPath: "/var/lib/cogmo/repos/fixture",
        defaultBranch: "main",
        remoteUrl: "https://github.com/example/fixture.git",
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand: "true",
        taskTokenBudget: 200_000,
        taskWallTimeSeconds: 1800,
        maxConcurrentTasks: 1,
        verifyTimeoutSeconds: 30,
      })
      .then(expectOk),
  );
  const task = await runInTx((tx) =>
    store.insertTask(tx, {
      repoId: repo.id,
      goal: "a task the previous release started",
      triggerSource: "user",
      backend: "claude",
    }),
  );
  await parkCodingTaskAt(runInTx, store, task.id, "planning");
  await runInTx((tx) =>
    tx
      .update(codingTasks)
      .set({ worktreeAssignment: assignment })
      .where(eq(codingTasks.id, task.id)),
  );
  if (status !== "planning") await parkCodingTaskAt(runInTx, store, task.id, status);
  return task.id;
}
