/**
 * The plan's `allocateTaskWorktree` activity: derive the task's branch and
 * host worktree, persist the assignment under the run's token, and cut the
 * branch.
 */

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { loadTaskAndRepo, type TaskStoreDeps } from "./coding-run.js";
import { ownedWrite, type RunOwner } from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";
import type { HostPathWorktreeAssignment } from "./types.js";
import { allocateWorktree, readHeadSha } from "./worktree.js";

export interface AllocateTaskWorktreeDeps extends TaskStoreDeps {
  /** Host root for per-task git worktrees — `${worktreesDir}/<repo>/<taskId>`. */
  worktreesDir: string;
}

/**
 * Idempotent on the row: an assignment already persisted is reused;
 * otherwise one is derived from the task id, its base the commit the parent
 * repo's HEAD names, and persisted under the run's token before the branch
 * is cut at that base, with the seed's directory laid over it. A run that no
 * longer owns the task writes nothing and cuts nothing.
 *
 * The worktree is a standalone host clone on the task branch. An empty
 * parent names no HEAD, so its assignment carries no base, and the branch
 * is cut at the parent's current HEAD. A saved base the parent no longer
 * holds fails the checkout, which throws. A persisted `git-remote`
 * assignment is an invariant violation: only a terminal row from an earlier
 * release holds one.
 */
export async function allocateTaskWorktree(
  deps: AllocateTaskWorktreeDeps,
  args: RunOwner,
  signal: AbortSignal,
): Promise<Result<"allocated", RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const persisted = task.worktreeAssignment;
  if (persisted !== null && persisted.type !== "host-path") {
    throw new Error(`allocateTaskWorktree requires a host-path assignment, got ${persisted.type}`);
  }
  const assignment =
    persisted ??
    (await hostPathAssignment(repo, {
      branch: taskBranchFor(task),
      worktreePath: worktreePathFor(deps.worktreesDir, repo.name, args.taskId),
    }));
  if (persisted === null) {
    const written = await deps.runInTx((tx) =>
      deps.store.setOwnedTaskFields(tx, args.taskId, args.token, {
        worktreeAssignment: assignment,
      }),
    );
    const owned = ownedWrite(written);
    if (owned.isErr()) return err(owned.error);
  }
  await allocateWorktree({
    repoPath: repo.localPath,
    branch: assignment.branch,
    worktreePath: assignment.worktreePath,
    remoteUrl: repo.remoteUrl,
    baseSha: assignment.baseSha ?? null,
    seedFrom: task.seed?.from ?? null,
    signal,
  });
  return ok("allocated");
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
 * The task's own branch, named by its full id: a UUIDv7's first 48 bits are
 * only its millisecond. A skill draft's is under `draft/`, which every
 * release's auto-register refuses, and `chk_coding_tasks_draft_shape` holds
 * it there.
 */
function taskBranchFor(task: CodingTaskRow): string {
  return match(task.triggerSource)
    .with("user", "evolution", "signal_pipeline", () => `cogmo/${task.id}`)
    .with("skill_draft", () => `draft/${task.id}`)
    .exhaustive();
}

/**
 * `${worktreesDir}/<repo>/<taskId>`, refusing a path outside `worktreesDir`
 * even if `repoName` carries traversal sequences. Repo-name validation in
 * `Transport.repos.add` is the first line; this is the second. Segment-aware:
 * `..foo` is a legal directory name, only `..` and `..<sep>` escape.
 */
function worktreePathFor(worktreesDir: string, repoName: string, taskId: string): string {
  const candidatePath = join(worktreesDir, repoName, taskId);
  const rel = relative(resolve(worktreesDir), resolve(candidatePath));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(
      `worktree path escape: repo.name="${repoName}" produced path outside worktreesDir`,
    );
  }
  return candidatePath;
}
