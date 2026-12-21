/**
 * The `provisionVerifyAskpass` activity: the task's host-side askpass dir,
 * which holds the PAT in plaintext and the SSH signing key, written for the
 * verify container to mount. It overwrites the dir, so a retry or a later
 * pass writes it afresh. The verify run releases it with its container
 * (`releaseVerifySandbox`), and the exit's removal of the task's containers
 * wipes it.
 */

import { provisionAskpass } from "../../sandbox/askpass.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";

export interface ProvisionVerifyAskpassDeps extends RepoIdentityDeps {
  askpassBaseDir: string;
}

export async function provisionVerifyAskpass(
  deps: ProvisionVerifyAskpassDeps,
  args: { taskId: string },
): Promise<void> {
  const { repo } = await loadTaskAndRepo(deps, args.taskId);
  const identity = await loadRepoIdentity(deps, repo);
  // `checkTaskCredentials` resolved it just before; a miss now is a secret
  // removed between the two, a throw the run records.
  if (identity.isErr()) throw new Error(`coding task ${args.taskId}'s GitHub identity is gone`);
  provisionAskpass({
    baseDir: deps.askpassBaseDir,
    rootTaskId: args.taskId,
    identity: identity.value,
  });
}
