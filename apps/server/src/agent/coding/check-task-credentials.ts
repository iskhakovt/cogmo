/**
 * A run's credentials gate, ahead of the container it creates: the Claude
 * OAuth token the session runs under, and for verify the repo's remote URL
 * and GitHub identity the push and the PR use. A miss is the task's
 * `credentials_unavailable` failure, recorded at source with its text.
 */

import { err, ok, type Result } from "neverthrow";
import { describeResolveIdentityError, resolveGitHubIdentity } from "../../secrets/github.js";
import { loadTaskAndRepo } from "./coding-run.js";
import {
  exitOfFailure,
  failOwnedTask,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import { parseRemoteUrl } from "./open-pr.js";
import type { RunExit } from "./run-exit.js";
import { loadSandboxEnv, type SandboxAuthDeps } from "./task-sandbox.js";

export interface CheckTaskCredentialsArgs extends RunOwner {
  /** `verify` also checks the remote URL and the GitHub identity; absent, the Claude token alone. */
  scope?: "verify";
}

export async function checkTaskCredentials(
  deps: OwnedWriteDeps & SandboxAuthDeps,
  args: CheckTaskCredentialsArgs,
): Promise<Result<"present", RunExit>> {
  const missing = args.scope === "verify" ? await missingForVerify(deps, args.taskId) : null;
  const auth = missing === null ? await loadSandboxEnv(deps) : null;
  const detail = missing ?? (auth?.isErr() ? auth.error.message : null);
  if (detail === null) return ok("present");
  const failure = { reason: "credentials_unavailable", detail } as const;
  return err(exitOfFailure(await failOwnedTask(deps, args, failure), failure));
}

/** The operator-actionable text of what verify's push and PR lack, or null. */
async function missingForVerify(
  deps: OwnedWriteDeps & SandboxAuthDeps,
  taskId: string,
): Promise<string | null> {
  const { repo } = await loadTaskAndRepo(deps, taskId);
  if (parseRemoteUrl(repo.remoteUrl) === null) {
    return `cannot parse owner/repo from remote URL: ${repo.remoteUrl}`;
  }
  const identity = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, repo.identityName),
  );
  return identity.isErr() ? describeResolveIdentityError(identity.error) : null;
}
