/**
 * The plan's `allocateTaskWorktree` activity: derive the task's branch and
 * host worktree, persist the assignment under the run's token, and cut the
 * branch.
 */

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { err, ok, type Result } from "neverthrow";
import type { SandboxClient } from "../../sandbox/index.js";
import { loadTaskAndRepo, type TaskStoreDeps } from "./coding-run.js";
import { ownedWrite, type RunOwner } from "./fail-owned-task.js";
import type { RunExit } from "./run-exit.js";
import type { CodingRepoRow } from "./store/index.js";
import type { HostPathWorktreeAssignment } from "./types.js";
import { allocateWorktree, readHeadSha } from "./worktree.js";

export interface AllocateTaskWorktreeDeps extends TaskStoreDeps {
  sandbox: Pick<SandboxClient, "capabilities">;
  /** Host root for per-task git worktrees — `${worktreesDir}/<repo>/<id-short>`. */
  worktreesDir: string;
}

/**
 * Idempotent on the row: an assignment already persisted is reused;
 * otherwise one is derived from the task id, its base the commit the parent
 * repo's HEAD names, and persisted under the run's token before the branch
 * is cut at that base. A run that no longer owns the task writes nothing and
 * cuts nothing.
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
  const transport = deps.sandbox.capabilities.workingTreeTransport;
  if (transport !== "bind-mount") {
    throw new Error(`coding needs a bind-mount backend, got ${transport}`);
  }
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const persisted = task.worktreeAssignment;
  if (persisted !== null && persisted.type !== "host-path") {
    throw new Error(`allocate-worktree requires a host-path assignment, got ${persisted.type}`);
  }
  const assignment =
    persisted ??
    (await hostPathAssignment(repo, {
      branch: taskBranchFor(args.taskId),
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
