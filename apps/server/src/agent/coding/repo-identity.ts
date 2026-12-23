/**
 * The GitHub identity a repo's push, fetch and PR run under, loaded inside
 * the activity that uses it. A miss is the task's `credentials_unavailable`
 * failure, with the operator-actionable text as its detail.
 */

import { err, ok, type Result } from "neverthrow";
import {
  describeResolveIdentityError,
  type GitHubIdentity,
  resolveGitHubIdentity,
} from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { TaskStoreDeps } from "./coding-run.js";
import type { CodingRepoRow } from "./store/index.js";
import type { TaskFailure } from "./types.js";

export interface RepoIdentityDeps extends TaskStoreDeps {
  secretsStore: SecretsStore;
}

export async function loadRepoIdentity(
  deps: RepoIdentityDeps,
  repo: Pick<CodingRepoRow, "identityName">,
): Promise<Result<GitHubIdentity, TaskFailure>> {
  const identity = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, repo.identityName),
  );
  if (identity.isErr()) {
    return err({
      reason: "credentials_unavailable",
      detail: describeResolveIdentityError(identity.error),
    });
  }
  return ok(identity.value);
}
