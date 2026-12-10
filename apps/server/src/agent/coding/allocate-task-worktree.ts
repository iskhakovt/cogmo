/**
 * The plan phase's `allocate-worktree` stage: derive the task's branch and
 * host worktree, persist the assignment, and cut the branch.
 */

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { SandboxClient } from "../../sandbox/index.js";
import type { CodingRun, TaskStoreDeps } from "./coding-run.js";
import type { CodingRepoRow } from "./store/index.js";
import type { HostPathWorktreeAssignment, WorktreeAssignment } from "./types.js";
import { allocateWorktree, readHeadSha } from "./worktree.js";

interface AllocateTaskWorktreeDeps extends TaskStoreDeps {
  sandbox: Pick<SandboxClient, "capabilities">;
  /** Host root for per-task git worktrees — `${worktreesDir}/<repo>/<id-short>`. */
  worktreesDir: string;
}

/**
 * Idempotent reconcile: an assignment a previous attempt persisted is
 * reused; otherwise one is derived from the task id, its base the commit
 * the parent repo's HEAD names, and persisted before the branch is cut at
 * that base. `onAssigned` hears it at that moment, so the failure path can
 * tear down a half-materialised worktree even when the step throws.
 *
 * The worktree is a standalone host clone on the task branch. An empty
 * parent names no HEAD, so its assignment carries no base, and the branch
 * is cut at the parent's current HEAD on a retry. A saved base the parent
 * no longer holds fails the checkout, so the step throws. A persisted
 * `git-remote` assignment is an invariant violation: only a terminal row
 * from an earlier release holds one. The run reads the assignment from the
 * task row, where the step wrote it.
 */
export async function allocateTaskWorktree(
  run: CodingRun,
  deps: AllocateTaskWorktreeDeps,
  args: {
    repo: CodingRepoRow;
    persisted: WorktreeAssignment | null;
    onAssigned: (assignment: WorktreeAssignment) => void;
  },
): Promise<WorktreeAssignment> {
  const { repo } = args;
  let assignment = args.persisted;
  const assign = async (next: HostPathWorktreeAssignment): Promise<WorktreeAssignment> => {
    assignment = next;
    args.onAssigned(next);
    await deps.runInTx((tx) => deps.store.setTaskWorktreeAssignment(tx, run.taskId, next));
    return next;
  };

  await run.stepRun("allocate-worktree", async () => {
    const transport = deps.sandbox.capabilities.workingTreeTransport;
    if (transport !== "bind-mount") {
      throw new Error(`coding needs a bind-mount backend, got ${transport}`);
    }
    const hostPath =
      assignment ??
      (await assign(
        await hostPathAssignment(repo, {
          branch: taskBranchFor(run.taskId),
          worktreePath: worktreePathFor(deps.worktreesDir, repo.name, run.taskId),
        }),
      ));
    if (hostPath.type !== "host-path") {
      throw new Error(`allocate-worktree requires a host-path assignment, got ${hostPath.type}`);
    }
    await allocateWorktree({
      repoPath: repo.localPath,
      branch: hostPath.branch,
      worktreePath: hostPath.worktreePath,
      remoteUrl: repo.remoteUrl,
      baseSha: hostPath.baseSha ?? null,
    });
  });

  if (!assignment) {
    throw new Error("allocate-worktree completed without setting worktreeAssignment");
  }
  return assignment;
}

/** A fresh host-path assignment, its base the commit the parent's HEAD names. */
async function hostPathAssignment(
  repo: CodingRepoRow,
  at: { branch: string; worktreePath: string },
): Promise<HostPathWorktreeAssignment> {
  const baseSha = await readHeadSha(repo.localPath);
  return { type: "host-path", ...at, ...(baseSha !== null && { baseSha }) };
}

/**
 * 12 hex chars: the 48-bit prefix of the UUIDv7, which is its full unix-ms
 * timestamp. Two tasks created in the same millisecond could still collide
 * (~1 in 16 from the next nibble), which single-user concurrency makes
 * effectively impossible.
 */
function idShortFor(taskId: string): string {
  return taskId.replaceAll("-", "").slice(0, 12);
}

function taskBranchFor(taskId: string): string {
  return `cogmo/${idShortFor(taskId)}`;
}

/**
 * `${worktreesDir}/<repo>/<idShort>`, refusing a path outside `worktreesDir`
 * even if `repoName` carries traversal sequences. Repo-name validation in
 * `Transport.repos.add` is the first line; this is the second. Segment-aware:
 * `..foo` is a legal directory name, only `..` and `..<sep>` escape.
 */
function worktreePathFor(worktreesDir: string, repoName: string, taskId: string): string {
  const candidatePath = join(worktreesDir, repoName, idShortFor(taskId));
  const rel = relative(resolve(worktreesDir), resolve(candidatePath));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `worktree path escape: repo.name="${repoName}" produced path outside worktreesDir`,
    );
  }
  return candidatePath;
}
