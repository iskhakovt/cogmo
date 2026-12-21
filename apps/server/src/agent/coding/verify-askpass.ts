/**
 * The verify container's askpass dir: the task's host-side dir, which holds
 * the PAT in plaintext and the SSH signing key, written for the container to
 * mount. `createTaskSandbox` writes it after removing the task's containers,
 * since the removal wipes the dir, and before the create, which mounts it.
 * It overwrites the dir, so a later pass writes it afresh. The verify run
 * releases it with its container (`releaseVerifySandbox`), and the exit's
 * removal of the task's containers wipes it.
 */

import { err, ok, type Result } from "neverthrow";
import { type AskpassMaterials, provisionAskpass } from "../../sandbox/askpass.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { failedExit, fenceEffect, type OwnedWriteDeps, type RunOwner } from "./fail-owned-task.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import type { RunExit } from "./run-exit.js";

export interface ProvisionVerifyAskpassDeps extends OwnedWriteDeps, RepoIdentityDeps {
  askpassBaseDir: string;
}

/**
 * Writes the dir once the fence passes, so an attempt that outlived its
 * timeout writes nothing after the exit's cleanup. A missing GitHub identity
 * fails the task `credentials_unavailable` under the run's token.
 */
export async function provisionVerifyAskpass(
  deps: ProvisionVerifyAskpassDeps,
  owner: RunOwner,
  signal: AbortSignal,
): Promise<Result<AskpassMaterials, RunExit>> {
  const { repo } = await loadTaskAndRepo(deps, owner.taskId);
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return failedExit(deps, owner, identity.error);
  const fenced = await fenceEffect(deps, owner, signal);
  if (fenced.isErr()) return err(fenced.error);
  return ok(
    provisionAskpass({
      baseDir: deps.askpassBaseDir,
      rootTaskId: owner.taskId,
      identity: identity.value,
    }),
  );
}
