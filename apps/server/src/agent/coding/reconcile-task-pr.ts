/**
 * The `reconcileTaskPr` activity, from the exit of a run past the push
 * (design/coding-delegation.md → Failure exits and cleanup → GitHub).
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { type CloseError, closeTaskPr } from "./close-task-pr.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { attachOpenTaskPr, type GitHubDeps } from "./open-pr.js";
import type { RepoIdentityDeps } from "./repo-identity.js";

const log = logger.child({ component: "coding.reconcile-task-pr" });

/**
 * On a `failed` or `cancelled` row, an open PR from the task's branch is
 * attached. For a skill draft's task the PR is then closed: its draft may
 * have ended while the PR was being created, and nothing else would. Only an
 * `unreachable` close is an error, which another attempt can clear; every
 * other failure is logged.
 */
export async function reconcileTaskPr(
  deps: RepoIdentityDeps & GitHubDeps,
  args: { taskId: string },
  signal: AbortSignal,
): Promise<Result<{ prNumber: number | null }, Extract<CloseError, { kind: "unreachable" }>>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const ended = match(task.status)
    .with(P.union("failed", "cancelled"), () => true)
    .with(
      P.union(
        "queued",
        "planning",
        "awaiting_approval",
        "executing",
        "pending_verify",
        "verifying",
        "pending_fix",
        "pushed",
        "pr_open",
      ),
      () => false,
    )
    .exhaustive();
  if (!ended) return ok({ prNumber: null });
  const prNumber = await attachOpenTaskPr(deps, task, repo, signal);
  if (task.triggerSource !== "skill_draft") return ok({ prNumber });
  const closed = await closeTaskPr(deps, args, signal);
  if (closed.isOk()) return ok({ prNumber });
  return match(closed.error)
    .returnType<Result<{ prNumber: number | null }, { kind: "unreachable" }>>()
    .with({ kind: "unreachable" }, (error) => err(error))
    .with(
      { kind: P.union("task_running", "not_found", "credentials_unavailable", "auth_failed") },
      ({ kind }) => {
        log.warn({ taskId: task.id, prNumber, reason: kind }, "ended draft task's PR not closed");
        return ok({ prNumber });
      },
    )
    .exhaustive();
}
