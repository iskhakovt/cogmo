/**
 * The verify run's stage session (design/coding-delegation.md → Tests without
 * credentials): the repo's install command, when it has one, then the
 * worktree's changes committed unsigned, and that commit checked out into the
 * scratch tree the suite runs in. The session holds no credential, since the
 * worktree's own config runs its filters here. The checkout carries none of
 * that config, so the suite reads the files the published tree holds. On a repo
 * with no install command the git-ignored files are copied beside them.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxClient, SandboxSession, SandboxSessionState } from "../../sandbox/index.js";
import type { Aborted } from "./aborted.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { commitWorktree } from "./commit-push.js";
import {
  combine,
  type ExecCapture,
  GIT_IDLE_MS,
  GIT_LOCAL_TOTAL_MS,
  HARDENED_CONFIG_FLAGS,
  runSignalled,
  runSignalledGit,
} from "./container-git.js";
import { failedExit, type OwnedWriteDeps, ownedWrite, type RunOwner } from "./fail-owned-task.js";
import { INSTALL_CANNOT_PASS, INSTALL_UNAVAILABLE } from "./install-command.js";
import type { RunExit } from "./run-exit.js";
import {
  CONTAINER_NOT_LIVE,
  liveRunContainer,
  STAGED_TREE_DIR,
  WORKTREE_DIR_IN_CONTAINER,
} from "./task-sandbox.js";
import { watchedWork } from "./task-watch.js";
import { PRESUBMIT_FIX_PASSES } from "./types.js";
import { runVerifyStreaming, type VerifyResult } from "./verify.js";

const log = logger.child({ component: "coding.stage-tree" });

/** The install command's cap, whose downloads the suite would otherwise make in its own. */
const INSTALL_TIMEOUT_SECONDS = 10 * 60;

/** The checkout, and separately the copy, of a large repo. */
const CHECKOUT_TOTAL_MS = 5 * 60 * 1000;

/**
 * Copies the paths git ignores from the worktree to `$1`, a wholly ignored
 * directory as one. A path git ignores is in no commit, so nothing checked out
 * is overwritten. `--no-empty-directory` lists a directory whose contents alone
 * are ignored once; without it git lists the contents too, and their second
 * copy fails on a hardlinked or read-only file.
 */
const COPY_IGNORED = [
  "set -o pipefail",
  "git -c core.fsmonitor=false ls-files -z --others --ignored --exclude-standard --directory --no-empty-directory" +
    ' | xargs -0 -r cp -a --reflink=auto --parents -t "$1" --',
].join("; ");

/**
 * The checkout reads no git config or attributes but its own: a filter the
 * worktree configured ran in this container and could have written the user's
 * or the system's, and one there would change the files the suite reads. Git
 * reads the user's attributes file with no config naming it.
 */
const NO_AMBIENT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
} as const;
const NO_USER_ATTRIBUTES = ["-c", "core.attributesFile=/dev/null"] as const;

export interface StageWorktreeParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** The worktree inside the container, `/workspace`. */
  worktreeDir: string;
  /** The empty directory the checkout goes to, outside the worktree. */
  treeDir: string;
  taskId: string;
  branch: string;
  /** What the checkout's `origin/HEAD` names. */
  defaultBranch: string;
  /** The checkout's `origin`, for a suite that reads it. */
  remoteUrl: string;
  /** Copy the paths git ignores beside the checkout: what the author installed, for a suite that needs it. */
  copyIgnored: boolean;
  signal: AbortSignal;
}

export type StageWorktreeResult =
  { kind: "staged"; sha: string } | { kind: "failed"; output: string } | Aborted;

/** Commits the worktree and checks the commit out into `treeDir`. */
export async function stageWorktree(params: StageWorktreeParams): Promise<StageWorktreeResult> {
  const { container, worktreeDir, treeDir, signal } = params;
  const inWorktree = (args: ReadonlyArray<string>) =>
    runSignalledGit(
      container,
      [...HARDENED_CONFIG_FLAGS, ...args],
      {
        workingDir: worktreeDir,
        env: {},
        timeoutMs: GIT_LOCAL_TOTAL_MS,
        idleTimeoutMs: GIT_IDLE_MS,
      },
      signal,
    );
  const committed = await commitWorktree(inWorktree, {
    authorName: "Cogmo (staged)",
    message: `staged: ${params.taskId}`,
  });
  if (committed.isErr()) {
    return match(committed.error)
      .returnType<StageWorktreeResult>()
      .with({ kind: "aborted" }, (aborted) => aborted)
      .with({ kind: "failed" }, ({ stage, output }) => ({
        kind: "failed",
        output: `git ${stage} failed\n\n${output}`,
      }))
      .exhaustive();
  }
  const { sha } = committed.value;

  const inTree = (args: ReadonlyArray<string>, timeoutMs: number) =>
    runSignalledGit(
      container,
      [...HARDENED_CONFIG_FLAGS, ...NO_USER_ATTRIBUTES, ...args],
      // A checkout prints nothing while it writes, so only the total caps it.
      { workingDir: treeDir, env: NO_AMBIENT_ENV, timeoutMs, idleTimeoutMs: timeoutMs },
      signal,
    );
  const copyIgnored = () =>
    runSignalled(
      container,
      ["bash", "-c", COPY_IGNORED, "copy-ignored", treeDir],
      {
        workingDir: worktreeDir,
        env: {},
        timeoutMs: CHECKOUT_TOTAL_MS,
        idleTimeoutMs: CHECKOUT_TOTAL_MS,
      },
      signal,
    );
  const steps: ReadonlyArray<() => Promise<Result<ExecCapture, Aborted>>> = [
    // The worktree's filters ran above and could have left git config here,
    // which `init` would keep. The directory is a mount, so only its contents go.
    () =>
      runSignalled(
        container,
        ["find", treeDir, "-mindepth", "1", "-delete"],
        {
          workingDir: "/",
          env: {},
          timeoutMs: GIT_LOCAL_TOTAL_MS,
          idleTimeoutMs: GIT_LOCAL_TOTAL_MS,
        },
        signal,
      ),
    () => inTree(["init", "--quiet", `--initial-branch=${params.branch}`], GIT_LOCAL_TOTAL_MS),
    () => inTree(["remote", "add", "origin", params.remoteUrl], GIT_LOCAL_TOTAL_MS),
    () =>
      inTree(
        [
          "fetch",
          "--quiet",
          "--no-recurse-submodules",
          // Without it a shallow worktree's refs are refused, at exit 0.
          "--update-shallow",
          worktreeDir,
          "+HEAD:refs/cogmo/staged",
          // Every branch the author's clone has, bar the one checked out below.
          "+refs/heads/*:refs/heads/*",
          `^refs/heads/${params.branch}`,
          "+refs/remotes/origin/*:refs/remotes/origin/*",
          "^refs/remotes/origin/HEAD",
          "+refs/tags/*:refs/tags/*",
        ],
        CHECKOUT_TOTAL_MS,
      ),
    () =>
      inTree(
        ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${params.defaultBranch}`],
        GIT_LOCAL_TOTAL_MS,
      ),
    () => inTree(["checkout", "--quiet", "-B", params.branch, sha], CHECKOUT_TOTAL_MS),
    ...(params.copyIgnored ? [copyIgnored] : []),
  ];
  for (const step of steps) {
    const run = await step();
    if (run.isErr()) return run.error;
    if (run.value.exitCode !== 0) return { kind: "failed", output: combine(run.value) };
  }
  return { kind: "staged", sha };
}

export interface StageTreeDeps extends OwnedWriteDeps {
  sandbox: Pick<SandboxClient, "tryResumeByTaskId">;
}

export interface StageTreeArgs extends RunOwner {
  /** The stage session the run created. */
  state: SandboxSessionState;
  /**
   * The run's pass, from its trigger. Absent from a run opened before a failed
   * install command was handed back, whose history has no hand-back: the task fails.
   */
  fixPass?: number;
  /**
   * How long the run waits before it repeats an install command that exits
   * {@link INSTALL_UNAVAILABLE}. Absent when it has no wait left: the task fails.
   */
  retryInSeconds?: number;
}

/**
 * The staged commit; the task handed back for a fix pass after a failed install
 * command; or `unavailable`, its install to be repeated after the wait.
 */
export type StageDecision = { sha: string } | "hand_back" | "unavailable";

type Staging =
  StageWorktreeResult | { kind: "install_failed"; verdict: VerifyResult } | { kind: "not_live" };

/**
 * The `stageTree` activity: the staged commit's sha, `stage_failed` with git's
 * output, or a failed install command recorded for a fix pass. With no pass
 * left, or on {@link INSTALL_CANNOT_PASS}, that is the task's failure. One that
 * exits {@link INSTALL_UNAVAILABLE} spends no pass: the run waits and repeats
 * it, and with no wait left the task fails `install_unavailable`.
 */
export async function stageTree(
  deps: StageTreeDeps,
  args: StageTreeArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<StageDecision, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const assignment = task.worktreeAssignment;
  // The plan run allocated it; the claim's pass reached verify through it.
  if (assignment === null) throw new Error(`coding task ${args.taskId} has no worktree`);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["verifying"] },
    bounds,
    async (signal): Promise<Staging> => {
      const container = await liveRunContainer(deps.sandbox, args.taskId, args.state);
      if (container === null) return { kind: "not_live" };
      const installCommand = repo.verifyInstallCommand;
      if (installCommand !== null) {
        const installed = await runVerifyStreaming({
          container,
          command: installCommand,
          timeoutSeconds: INSTALL_TIMEOUT_SECONDS,
          signal,
        });
        if (installed.isErr()) return installed.error;
        if (!installed.value.ok) return { kind: "install_failed", verdict: installed.value };
      }
      return stageWorktree({
        container,
        worktreeDir: WORKTREE_DIR_IN_CONTAINER,
        treeDir: STAGED_TREE_DIR,
        taskId: args.taskId,
        branch: assignment.branch,
        defaultBranch: repo.defaultBranch,
        remoteUrl: repo.remoteUrl,
        copyIgnored: installCommand === null,
        signal,
      });
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<StageDecision, RunExit>>>()
    .with({ kind: "staged" }, async ({ sha }) => ok({ sha }))
    .with({ kind: "failed" }, ({ output }) =>
      failedExit(deps, args, { reason: "stage_failed", detail: output }),
    )
    .with({ kind: "install_failed" }, ({ verdict }) => recordInstallFailure(deps, args, verdict))
    .with({ kind: "not_live" }, () => failedExit(deps, args, CONTAINER_NOT_LIVE))
    .with({ kind: "aborted" }, () => {
      // `watchedWork` returns the watch's exit or throws Temporal's
      // cancellation for any abort; an abort with neither is a bug.
      throw new Error("staging aborted with no abort signalled");
    })
    .exhaustive();
}

async function recordInstallFailure(
  deps: OwnedWriteDeps,
  args: StageTreeArgs,
  verdict: VerifyResult,
): Promise<Result<StageDecision, RunExit>> {
  const { taskId, token, fixPass, retryInSeconds } = args;
  const output = `exit ${verdict.exitCode}\n\n${verdict.output}`;
  if (verdict.exitCode === INSTALL_UNAVAILABLE) {
    if (retryInSeconds === undefined) {
      return failedExit(deps, args, { reason: "install_unavailable", detail: output });
    }
    const installRetryAt = new Date(Date.now() + retryInSeconds * 1000);
    log.warn({ taskId, installRetryAt, output }, "install command could not reach its downloads");
    const waiting = await deps.runInTx((tx) =>
      deps.store.setOwnedTaskFields(tx, taskId, token, { installRetryAt }),
    );
    return ownedWrite(waiting).map(() => "unavailable" as const);
  }
  const reason = "install_failed";
  const mayPass = verdict.exitCode !== INSTALL_CANNOT_PASS;
  if (!mayPass || fixPass === undefined || fixPass >= PRESUBMIT_FIX_PASSES) {
    return failedExit(deps, args, { reason, detail: output });
  }
  const written = await deps.runInTx((tx) =>
    deps.store.setOwnedTaskFields(tx, taskId, token, {
      verifyFindings: { runId: token, fixPass, reason, output },
    }),
  );
  return ownedWrite(written).map(() => "hand_back" as const);
}
