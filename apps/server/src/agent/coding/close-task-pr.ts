/**
 * Closes a finished task's pull request (design/coding-delegation.md → Draft
 * tasks → Closing a PR). It writes nothing to the task and keeps the branch,
 * which a draft's next attempt is seeded from.
 */

import { RequestError } from "@octokit/request-error";
import type { Octokit } from "@octokit/rest";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import { logger } from "../../logger.js";
import { loadTaskAndRepo } from "./coding-run.js";
import {
  findOpenTaskPr,
  type GitHubDeps,
  isGitHubAuthError,
  octokitFor,
  parseRemoteUrl,
  parseResponse,
  type Remote,
  RepoSchema,
  readPull,
  requestSignal,
} from "./open-pr.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import {
  type CodingRepoRow,
  type CodingTaskRow,
  type CodingTaskStatus,
  isTerminalCodingTaskStatus,
} from "./store/index.js";

const log = logger.child({ component: "coding.close-task-pr" });

/** `none`: the task has no PR. `already_closed`: by an earlier close, or by hand. */
export type CloseOutcome =
  { kind: "none" } | { kind: "closed" } | { kind: "already_closed" } | { kind: "merged" };

/**
 * Why the PR was not closed. `not_found`: GitHub shows no such PR, or one
 * whose head is not the task's branch. GitHub's messages are logged only.
 */
export type CloseError =
  | { kind: "task_running"; status: CodingTaskStatus }
  | { kind: "not_found" }
  | { kind: "credentials_unavailable" }
  | { kind: "auth_failed" }
  | { kind: "unreachable" };

const PullStateSchema = z.object({ state: z.enum(["open", "closed"]), merged: z.boolean() });
const RecordedPullSchema = PullStateSchema.extend({
  head: z.object({ ref: z.string(), repo: RepoSchema.nullable() }),
  base: z.object({ repo: RepoSchema }),
});

/**
 * Closes the PR on the task's row, in the repository its URL names, or an
 * open one from the task's branch at its published commit when the row has
 * none. A repeat reads what the first left. An aborted call throws `signal`'s
 * reason.
 */
export async function closeTaskPr(
  deps: RepoIdentityDeps & GitHubDeps,
  args: { taskId: string },
  signal: AbortSignal,
): Promise<Result<CloseOutcome, CloseError>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  signal.throwIfAborted();
  if (!isTerminalCodingTaskStatus(task.status)) {
    return err({ kind: "task_running", status: task.status });
  }
  // Only a published task can have a PR to look up.
  if (task.prMetadata === null && task.publishedCommit === null) return ok({ kind: "none" });
  const identity = await loadRepoIdentity(deps, repo);
  signal.throwIfAborted();
  if (identity.isErr()) return err({ kind: "credentials_unavailable" });
  const octokit = octokitFor(deps, identity.value);
  const closed =
    task.prMetadata === null
      ? await closeUnrecorded(deps, octokit, task, repo, signal)
      : await closeRecorded(deps, octokit, task, task.prMetadata, signal);
  signal.throwIfAborted();
  return closed.map((outcome) => {
    log.info({ taskId: task.id, outcome: outcome.kind }, "task's PR close settled");
    return outcome;
  });
}

async function closeUnrecorded(
  deps: GitHubDeps,
  octokit: Octokit,
  task: CodingTaskRow,
  repo: CodingRepoRow,
  signal: AbortSignal,
): Promise<Result<CloseOutcome, CloseError>> {
  const remote = parseRemoteUrl(repo.remoteUrl);
  // The remote names no GitHub repository any more, so no PR can be found by it.
  if (remote === null) return ok({ kind: "none" });
  if (task.worktreeAssignment === null || task.publishedCommit === null) {
    throw new Error(`coding task ${task.id} published nothing to look a PR up by`);
  }
  const refs = {
    branch: task.worktreeAssignment.branch,
    base: repo.defaultBranch,
    sha: task.publishedCommit.commitSha,
  };
  const found = await findOpenTaskPr(deps, octokit, remote, refs, signal);
  if (found.isErr()) return err(refusal(task.id, found.error));
  if (found.value === null) return ok({ kind: "none" });
  return close(deps, octokit, task.id, remote, found.value.number, signal);
}

async function closeRecorded(
  deps: GitHubDeps,
  octokit: Octokit,
  task: CodingTaskRow,
  recorded: { url: string; number: number },
  signal: AbortSignal,
): Promise<Result<CloseOutcome, CloseError>> {
  const remote = parseRemoteUrl(recorded.url);
  if (remote === null) throw new Error(`coding task ${task.id}'s PR URL does not parse`);
  const read = await readPull(deps, octokit, remote, recorded.number, RecordedPullSchema, signal);
  if (read.isErr()) return err(pullRefusal(task.id, read.error));
  const { head, base } = read.value;
  // Against the base's repository, not the URL's, which a rename leaves behind.
  if (
    head.ref !== task.worktreeAssignment?.branch ||
    head.repo?.full_name !== base.repo.full_name
  ) {
    log.warn({ taskId: task.id, prNumber: recorded.number }, "PR's head is not the task's branch");
    return err({ kind: "not_found" });
  }
  return match(read.value)
    .returnType<Promise<Result<CloseOutcome, CloseError>>>()
    .with({ merged: true }, async () => ok({ kind: "merged" }))
    .with({ state: "closed" }, async () => ok({ kind: "already_closed" }))
    .with({ state: "open" }, () => close(deps, octokit, task.id, remote, recorded.number, signal))
    .exhaustive();
}

/** Closes an open PR, and reads from the answer whether a merge came first. */
async function close(
  deps: GitHubDeps,
  octokit: Octokit,
  taskId: string,
  remote: Remote,
  number: number,
  signal: AbortSignal,
): Promise<Result<CloseOutcome, CloseError>> {
  const answered = await ResultAsync.fromPromise(
    octokit.pulls
      .update({
        owner: remote.owner,
        repo: remote.repo,
        pull_number: number,
        state: "closed",
        request: { signal: requestSignal(deps, signal) },
      })
      .then(({ data }) => parseResponse(PullStateSchema, data, "pull request close")),
    (error: unknown) => error,
  );
  if (answered.isErr()) return err(pullRefusal(taskId, answered.error));
  return match(answered.value)
    .returnType<Result<CloseOutcome, CloseError>>()
    .with({ merged: true }, () => ok({ kind: "merged" }))
    .with({ state: "closed" }, () => ok({ kind: "closed" }))
    .with({ state: "open" }, () => {
      log.warn({ taskId, prNumber: number }, "GitHub left the PR open");
      return err({ kind: "unreachable" });
    })
    .exhaustive();
}

/** {@link refusal} for a request naming one PR, whose 404 says it is not there. */
function pullRefusal(taskId: string, error: unknown): CloseError {
  if (error instanceof RequestError && error.status === 404) {
    log.warn({ err: error, taskId }, "the task's PR is not on GitHub");
    return { kind: "not_found" };
  }
  return refusal(taskId, error);
}

function refusal(taskId: string, error: unknown): CloseError {
  log.warn({ err: error, taskId }, "a request to close the task's PR failed");
  return { kind: isGitHubAuthError(error) ? "auth_failed" : "unreachable" };
}
