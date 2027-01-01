/** Fixtures for the coding task's tests: rows, sandboxes, exec handles and presubmit deps. */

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
  type OwnedTaskFields,
} from "../agent/coding/store/index.js";
import { codingTasks } from "../agent/coding/store/schema.js";
import type {
  PresubmitVerdict,
  PrMetadata,
  VerifyFindings,
  WorktreeAssignment,
} from "../agent/coding/types.js";
import type { Transactor } from "../db/index.js";
import { type ExecBackend, runExec } from "../sandbox/exec-run.js";
import {
  type ExecFailure,
  type ExecOptions,
  type ExecStreamingHandle,
  type SandboxClient,
  type SandboxSession,
  type SandboxSessionState,
  unwrapExit,
} from "../sandbox/index.js";
import {
  DEFAULT_GITHUB_IDENTITY_NAME,
  type GitHubIdentity,
  gitHubIdentitySecretName,
  serializeGitHubIdentity,
} from "../secrets/github.js";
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
    authorRunsCode: true,
    verifyInstallCommand: null,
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
    profileId: null,
    origin: null,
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
    publishedCommit: null,
    verifyFindings: null,
    seed: null,
    installRetryAt: null,
    status: "queued",
    failureReason: null,
    failureDetail: null,
    usageResetsAt: null,
    resourceUsage: null,
    idempotencyKey: null,
    claimedByRunId: null,
    presubmitVerdict: null,
    presubmitFixPasses: 0,
    verifyOutput: null,
    createdAt: FIXTURE_EPOCH,
    ...overrides,
  };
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

/** The GitHub identity {@link identitySecrets} holds. */
export const FIXTURE_IDENTITY: GitHubIdentity = {
  pat: "ghp_test",
  sshPrivateKey: "-----BEGIN OPENSSH PRIVATE KEY-----",
  sshPublicKey: "ssh-ed25519 AAAA",
  login: "cogmo-bot",
  id: "12345",
};

/** An identity whose key type takes OpenSSH 10.6. */
export const HYBRID_IDENTITY: GitHubIdentity = {
  ...FIXTURE_IDENTITY,
  sshPublicKey: "ssh-mldsa44-ed25519 AAAA",
};

/** Secrets store holding the Claude Code token and the default GitHub identity. */
export function identitySecrets(
  identity: GitHubIdentity = FIXTURE_IDENTITY,
): MockProxy<SecretsStore> {
  const secrets = mock<SecretsStore>();
  secrets.getSecret.mockImplementation(async (_tx, name) => {
    if (name === CLAUDE_CODE_OAUTH_TOKEN_SECRET) return FIXTURE_OAUTH_TOKEN;
    if (name === gitHubIdentitySecretName(DEFAULT_GITHUB_IDENTITY_NAME)) {
      return serializeGitHubIdentity(identity);
    }
    return undefined;
  });
  return secrets;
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
  sandbox: SandboxClient;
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
  const state: SandboxSessionState = {
    taskId: FIXTURE_TASK_ID,
    containerRowId: "row-1",
    dockerId: "docker-1",
  };
  const session: SandboxSession = {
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
  const sandbox: SandboxClient = {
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
    draftStore: mock<PresubmitDeps["draftStore"]>(),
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

/** A suite that failed at the first pass. */
export const FAILED_SUITE_FINDINGS = {
  runId: "verify-run-1",
  fixPass: 0,
  reason: "verify_failed",
  output: "exit 1\n\n1 failed\n",
} satisfies VerifyFindings;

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

/** The run {@link writeAsPlanRun} claims an unclaimed task for. */
export const PLAN_RUN = "plan-run-1";

/**
 * Writes `fields` as the run that owns the task at `planning`. A `queued` task,
 * or an unclaimed one at `planning`, is claimed for the write first.
 */
export async function writeAsPlanRun(
  runInTx: Transactor,
  store: CodingStore,
  taskId: string,
  fields: OwnedTaskFields,
): Promise<void> {
  await runInTx(async (tx) => {
    const held = (await store.getTaskClaim(tx, taskId))?.claimedByRunId ?? null;
    if (held === null) {
      await store.transitionTaskStatus(tx, taskId, "queued", "planning", { claim: PLAN_RUN });
    }
    const written = await store.setOwnedTaskFields(tx, taskId, held ?? PLAN_RUN, fields);
    if (written.kind !== "written") {
      throw new Error(`writeAsPlanRun: task ${taskId} read ${written.kind}`);
    }
  });
}

/**
 * Drives a task row from its current status to `status` through the store's
 * own writers, so the row carries the per-state data its CHECKs tie to each
 * status: a plan from `awaiting_approval`, an approval from `executing`, PR
 * metadata at `pr_open`, and at `pending_fix` the first pass granted on
 * {@link REFUSED_PRESUBMIT_VERDICT}. A `failed` row records
 * `unexpected_error`; a `cancelled` row `user_cancelled`. The claim writers
 * are called without a run id, so `claimed_by_run_id` stays null up to
 * `planning`; the plan is {@link PLAN_RUN}'s write, whose claim stays unless the
 * row had one, and a `pending_fix` row holds the refusing run's.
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
      await writeAsPlanRun(runInTx, store, taskId, { plan: "1. step\n2. step" });
    }
    if (to === "pr_open") {
      await runInTx((tx) => store.attachTaskPr(tx, taskId, PARKED_PR_METADATA));
    }
    const claim =
      to === "verifying" && status === "pending_fix"
        ? { claim: REFUSED_PRESUBMIT_VERDICT.runId }
        : {};
    const transition = await runInTx((tx) =>
      store.transitionTaskStatus(tx, taskId, from, to, claim),
    );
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
 * `planning`, where `allocateTaskWorktree` writes it. Written to the column, not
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
        verifyCommand: "pnpm test",
        authorRunsCode: true,
        verifyInstallCommand: null,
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

/**
 * Makes `taskId` a skill draft's task on its `draft/` branch, with
 * `publishedSha` as its published commit. Returns the branch.
 */
export async function makeDraftTask(
  runInTx: Transactor,
  taskId: string,
  publishedSha: string | null,
): Promise<string> {
  const branch = `draft/${taskId}`;
  await runInTx((tx) =>
    tx
      .update(codingTasks)
      .set({
        triggerSource: "skill_draft",
        triggerRef: "draft-1",
        idempotencyKey: `skill-draft:draft-1:1:${taskId}`,
        worktreeAssignment: { type: "host-path", branch, worktreePath: `/worktrees/${taskId}` },
        publishedCommit:
          publishedSha === null ? null : { commitSha: publishedSha, treeSha: "0".repeat(40) },
      })
      .where(eq(codingTasks.id, taskId)),
  );
  return branch;
}
