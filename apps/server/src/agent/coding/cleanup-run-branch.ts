/**
 * Event-driven cleanup of `cogmo/run/<task-id>` refs on the GitHub remote.
 *
 * The orchestrator force-pushes a per-task run-branch in `allocate-worktree`
 * so the managed sandbox can clone it, and execute pushes Claude's commits
 * to it. `coding/task/pr-opened` deletes it: the PR head `cogmo/<idShort>`
 * carries the work. A failed task keeps it: on git-remote it is the only
 * copy of a failed task's work, and the weekly sweep
 * (`cleanup-orphan-run-branches.ts`) deletes it once its retention passes.
 * The sweep is also the safety net for a `pr-opened` whose delete never ran.
 * See design/coding-delegation.md → Failed-run branch retention.
 */

import { RequestError } from "@octokit/request-error";
import { Octokit } from "@octokit/rest";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { describeResolveIdentityError, resolveGitHubIdentity } from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { runBranchFor } from "./git-as-transport.js";
import { parseRemoteUrl } from "./open-pr.js";
import type { CodingStore } from "./store/index.js";

const log = logger.child({ component: "coding.cleanup-run-branch" });

export interface CleanupRunBranchDeps {
  runInTx: Transactor;
  store: CodingStore;
  secretsStore: SecretsStore;
  /**
   * Optional Octokit factory — tests inject a stub. Production omits it
   * and we construct a real client from the resolved identity's PAT.
   */
  octokitFactory?: (pat: string) => Octokit;
}

/**
 * What a cleanup run did. `not_found`: nothing to delete — the task or repo row is
 * gone, or GitHub answered 404 / 422 (already deleted). `unavailable`: the
 * remote URL does not parse or the identity does not resolve; the weekly
 * sweep stops on the same causes, so the branch stays until they are fixed.
 * The workflow's result, so it holds enums; the worker logs the text.
 */
export type RunBranchCleanup =
  | { kind: "deleted" }
  | { kind: "not_found"; missing: "task" | "repo" | "ref" }
  | { kind: "unavailable"; reason: "unparseable_remote" | "identity_unavailable" };

/**
 * Delete `cogmo/run/<task-id>` from the repo's remote. Idempotent: 404 and
 * 422 ("Reference does not exist") read as `not_found`. Every other status
 * throws, a permanent one (409, a protected branch) included, so the
 * activity retries each to its attempts and the weekly sweep is the backstop.
 */
export async function deleteRunBranch(
  deps: CleanupRunBranchDeps,
  args: { taskId: string },
): Promise<RunBranchCleanup> {
  const task = await deps.runInTx((tx) => deps.store.getTask(tx, args.taskId));
  if (!task) return { kind: "not_found", missing: "task" };
  const repo = await deps.runInTx((tx) => deps.store.getRepoById(tx, task.repoId));
  if (!repo) return { kind: "not_found", missing: "repo" };

  const remote = parseRemoteUrl(repo.remoteUrl);
  if (!remote) {
    log.warn({ taskId: args.taskId, remoteUrl: repo.remoteUrl }, "cannot parse remote");
    return { kind: "unavailable", reason: "unparseable_remote" };
  }

  const identityResult = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, repo.identityName),
  );
  if (identityResult.isErr()) {
    log.warn(
      { taskId: args.taskId, error: describeResolveIdentityError(identityResult.error) },
      "identity unavailable",
    );
    return { kind: "unavailable", reason: "identity_unavailable" };
  }
  const identity = identityResult.value;

  const octokit = deps.octokitFactory?.(identity.pat) ?? new Octokit({ auth: identity.pat });
  const ref = `heads/${runBranchFor(args.taskId)}`;

  try {
    await octokit.git.deleteRef({ owner: remote.owner, repo: remote.repo, ref });
    log.info({ taskId: args.taskId, ref, repo: repo.name }, "deleted run-branch");
    return { kind: "deleted" };
  } catch (err) {
    if (err instanceof RequestError && (err.status === 404 || err.status === 422)) {
      log.info({ taskId: args.taskId, ref, status: err.status }, "run-branch already gone");
      return { kind: "not_found", missing: "ref" };
    }
    throw err;
  }
}
