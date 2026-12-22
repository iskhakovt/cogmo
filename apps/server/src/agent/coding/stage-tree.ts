/**
 * The verify run's stage session (design/coding-delegation.md → Tests without
 * credentials): the worktree's changes committed unsigned, and that commit
 * checked out into the scratch tree the suite runs in. The session holds no
 * credential, since the worktree's own config runs its filters here. The
 * checkout carries none of that config, so the suite reads the files the
 * published tree holds, plus the git-ignored files copied beside them.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { SandboxClient, SandboxSession, SandboxSessionState } from "../../sandbox/index.js";
import { ABORTED, type Aborted } from "./aborted.js";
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
import { failedExit, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import {
  CONTAINER_NOT_LIVE,
  liveRunContainer,
  STAGED_TREE_DIR,
  WORKTREE_DIR_IN_CONTAINER,
} from "./task-sandbox.js";
import { watchedWork } from "./task-watch.js";

/** The checkout, and separately the copy, of a large repo. */
const CHECKOUT_TOTAL_MS = 5 * 60 * 1000;

/**
 * Copies the paths git ignores from the worktree to `$1`, a wholly ignored
 * directory as one. A path git ignores is in no commit, so nothing checked out
 * is overwritten.
 */
const COPY_IGNORED = [
  "set -o pipefail",
  "git -c core.fsmonitor=false ls-files -z --others --ignored --exclude-standard --directory" +
    ' | xargs -0 -r cp -a --reflink=auto --parents -t "$1" --',
].join("; ");

export interface StageWorktreeParams {
  container: Pick<SandboxSession, "execStreaming">;
  /** The worktree inside the container, `/workspace`. */
  worktreeDir: string;
  /** The empty directory the checkout goes to, outside the worktree. */
  treeDir: string;
  taskId: string;
  branch: string;
  /** The checkout's `origin`, for a suite that reads it. */
  remoteUrl: string;
  signal: AbortSignal;
}

export type StageWorktreeResult =
  { kind: "staged"; sha: string } | { kind: "failed"; output: string } | Aborted;

/** Commits the worktree and checks the commit out into `treeDir`. */
export async function stageWorktree(params: StageWorktreeParams): Promise<StageWorktreeResult> {
  const { container, worktreeDir, treeDir, signal } = params;
  // The callback `commitWorktree` runs git through can only return a capture,
  // so an abort leaves it as a throw, caught here.
  const aborted = new Error("staging aborted");
  const inWorktree = async (args: ReadonlyArray<string>): Promise<ExecCapture> => {
    const run = await runSignalledGit(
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
    if (run.isErr()) throw aborted;
    return run.value;
  };
  let committed: Awaited<ReturnType<typeof commitWorktree>>;
  try {
    committed = await commitWorktree(inWorktree, {
      authorName: "Cogmo (staged)",
      message: `staged: ${params.taskId}`,
    });
  } catch (e) {
    if (e === aborted) return ABORTED;
    throw e;
  }
  if (committed.isErr()) {
    const { stage, output } = committed.error;
    return { kind: "failed", output: `git ${stage} failed\n\n${output}` };
  }
  const { sha } = committed.value;

  const inTree = (args: ReadonlyArray<string>, timeoutMs: number) =>
    runSignalledGit(
      container,
      [...HARDENED_CONFIG_FLAGS, ...args],
      // A checkout prints nothing while it writes, so only the total caps it.
      { workingDir: treeDir, env: {}, timeoutMs, idleTimeoutMs: timeoutMs },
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
    () => inTree(["init", "--quiet"], GIT_LOCAL_TOTAL_MS),
    () => inTree(["remote", "add", "origin", params.remoteUrl], GIT_LOCAL_TOTAL_MS),
    () =>
      inTree(
        [
          "fetch",
          "--quiet",
          "--no-recurse-submodules",
          worktreeDir,
          "+HEAD:refs/cogmo/staged",
          "+refs/remotes/origin/*:refs/remotes/origin/*",
          "+refs/tags/*:refs/tags/*",
        ],
        CHECKOUT_TOTAL_MS,
      ),
    () => inTree(["checkout", "--quiet", "-B", params.branch, sha], CHECKOUT_TOTAL_MS),
    () =>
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
      ),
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
}

/** The `stageTree` activity: the staged commit's sha, or `stage_failed` with git's output. */
export async function stageTree(
  deps: StageTreeDeps,
  args: StageTreeArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<{ sha: string }, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const assignment = task.worktreeAssignment;
  // The plan run allocated it; the claim's pass reached verify through it.
  if (assignment === null) throw new Error(`coding task ${args.taskId} has no worktree`);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["verifying"] },
    bounds,
    async (signal): Promise<StageWorktreeResult | { kind: "not_live" }> => {
      const container = await liveRunContainer(deps.sandbox, args.taskId, args.state);
      if (container === null) return { kind: "not_live" };
      return stageWorktree({
        container,
        worktreeDir: WORKTREE_DIR_IN_CONTAINER,
        treeDir: STAGED_TREE_DIR,
        taskId: args.taskId,
        branch: assignment.branch,
        remoteUrl: repo.remoteUrl,
        signal,
      });
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<{ sha: string }, RunExit>>>()
    .with({ kind: "staged" }, async ({ sha }) => ok({ sha }))
    .with({ kind: "failed" }, ({ output }) =>
      failedExit(deps, args, { reason: "stage_failed", detail: output }),
    )
    .with({ kind: "not_live" }, () => failedExit(deps, args, CONTAINER_NOT_LIVE))
    .with({ kind: "aborted" }, () => {
      // `watchedWork` returns the watch's exit or throws Temporal's
      // cancellation for any abort; an abort with neither is a bug.
      throw new Error("staging aborted with no abort signalled");
    })
    .exhaustive();
}
