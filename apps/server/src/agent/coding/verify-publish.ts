/**
 * The verify run's publishing activities (design/coding-delegation.md →
 * Activities): `commitAndPush`, which refuses the old order's push; `markPushed`,
 * `verifying → pushed`; and `recordPrOpened`, the opened PR attached to the
 * task and `pushed → pr_open` with `coding/task/pr-opened` owed. GitHub's
 * messages stay on the row.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import type { SandboxSessionState } from "../../sandbox/index.js";
import { buildCodingTaskFailedEvent, buildCodingTaskPrOpenedEvent } from "../../temporal/events.js";
import { refusedOf } from "../../temporal/store/index.js";
import { describeError } from "../../util/describe-error.js";
import { loadTaskAndRepo, type TaskStoreDeps } from "./coding-run.js";
import {
  exitOfFailure,
  exitOfLeft,
  failedExit,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import { type GitHubDeps, getPullRequest, isGitHubAuthError, parseRemoteUrl } from "./open-pr.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskRow, leftRow } from "./store/index.js";
import { maskTaskFailure } from "./task-failure.js";
import { SINGLE_VERIFY_CONTAINER_REFUSED } from "./task-sandbox.js";
import type { TaskFailure } from "./types.js";

const log = logger.child({ component: "coding.verify-publish" });

export interface CommitAndPushArgs extends RunOwner {
  /** The container the run created. */
  state: SandboxSessionState;
}

/**
 * The `commitAndPush` activity, registered for the replay of a run opened
 * before the three sessions. Its container held the task's code beside the
 * push's credentials and was another process's, so nothing runs in it.
 */
export async function commitAndPush(
  deps: OwnedWriteDeps,
  args: CommitAndPushArgs,
): Promise<Result<never, RunExit>> {
  return failedExit(deps, args, SINGLE_VERIFY_CONTAINER_REFUSED);
}

/**
 * The `markPushed` activity: `verifying → pushed` under the run's token.
 * `pushed` under the same token is an earlier attempt's commit, so a repeat
 * reads it as its own success.
 */
export async function markPushed(
  deps: TaskStoreDeps,
  args: RunOwner,
): Promise<Result<"advanced", RunExit>> {
  const moved = await deps.runInTx((tx) =>
    deps.store.transitionTaskStatus(tx, args.taskId, "verifying", "pushed", {
      claimant: args.token,
    }),
  );
  return match(moved)
    .returnType<Result<"advanced", RunExit>>()
    .with({ kind: "transitioned" }, () => ok("advanced"))
    .with({ kind: "stale", status: "pushed", claimedByRunId: args.token }, () => ok("advanced"))
    .with({ kind: "stale" }, ({ status }) => err(exitOfLeft(leftRow(status))))
    .with({ kind: "not_found" }, (row) => err(exitOfLeft(row)))
    .exhaustive();
}

export interface RecordPrOpenedArgs extends RunOwner {
  prNumber: number;
  /** The tip the run published, which the PR's head must name. */
  branchSha: string;
}

/**
 * The `recordPrOpened` activity: the PR fetched by number, each request
 * ending at its deadline or at `signal`; a head other than the published tip
 * fails the task. Otherwise one transaction attaches the
 * PR and, on `attached` or `already`, moves `pushed → pr_open` under the
 * run's token with `pr-opened-<taskId>` owed; a task that left `pushed`
 * keeps the attached PR. A row holding another PR fails the task. Every
 * failure is `pr_open_failed`, bar a missing GitHub identity's
 * `credentials_unavailable` and a refused one's `pr_auth_failed`.
 *
 * A repeat whose earlier attempt committed returns that attempt's outcome,
 * the advance or the failure, before it asks GitHub again. An aborted attempt
 * throws its signal's reason and starts no write: after a worker shutdown
 * another attempt follows, and after a cancel or a timeout the workflow's exit
 * records the failure.
 */
export async function recordPrOpened(
  deps: OwnedWriteDeps & RepoIdentityDeps & GitHubDeps,
  args: RecordPrOpenedArgs,
  signal: AbortSignal,
): Promise<Result<"advanced", RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const earlier = recordedEarlier(task, args.token);
  if (earlier !== null) {
    void deps.relay.wake();
    return earlier;
  }
  const remote = parseRemoteUrl(repo.remoteUrl);
  if (remote === null) throw new Error(`coding repo ${repo.id}'s remote URL does not parse`);
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return fail(identity.error);
  const pr = await getPullRequest(deps, identity.value, remote, args.prNumber, signal);
  if (pr.isErr()) {
    return fail({
      reason: isGitHubAuthError(pr.error) ? "pr_auth_failed" : "pr_open_failed",
      detail: `PR #${args.prNumber} could not be read: ${describeError(pr.error)}`,
    });
  }
  if (pr.value.headSha !== args.branchSha) {
    return fail({
      reason: "pr_open_failed",
      detail: `PR #${args.prNumber} head ${pr.value.headSha} is not the published ${args.branchSha}`,
    });
  }
  const metadata = {
    url: pr.value.url,
    number: args.prNumber,
    branchSha: args.branchSha,
    openedAt: pr.value.createdAt,
  };
  if (signal.aborted) throw signal.reason;
  const recorded = await deps.runInTx(async (tx) => {
    const attached = await deps.store.attachTaskPr(tx, task.id, metadata);
    return match(attached)
      .returnType<Promise<{ result: Result<"advanced", RunExit>; owed: boolean }>>()
      .with({ kind: "attached" }, { kind: "already" }, async () => {
        const moved = await deps.store.transitionTaskStatus(tx, task.id, "pushed", "pr_open", {
          claimant: args.token,
        });
        return match(moved)
          .returnType<Promise<{ result: Result<"advanced", RunExit>; owed: boolean }>>()
          .with({ kind: "transitioned" }, async () => {
            const owed = await deps.owedEvents.record(tx, [
              buildCodingTaskPrOpenedEvent({ taskId: task.id, prNumber: args.prNumber }),
            ]);
            logRefused(task.id, refusedOf(owed));
            return { result: ok("advanced"), owed: true };
          })
          .with({ kind: "stale", status: "pr_open", claimedByRunId: args.token }, async () => ({
            result: ok("advanced"),
            owed: true,
          }))
          .with({ kind: "stale" }, async ({ status }) => ({
            result: err(exitOfLeft(leftRow(status))),
            owed: false,
          }))
          .with({ kind: "not_found" }, async (row) => ({
            result: err(exitOfLeft(row)),
            owed: false,
          }))
          .exhaustive();
      })
      .with({ kind: "conflict" }, async ({ heldNumber }) => {
        log.warn({ taskId: task.id, heldNumber, prNumber: args.prNumber }, "task holds another PR");
        const failure = maskTaskFailure({
          reason: "pr_open_failed",
          detail: `PR #${heldNumber} is attached; #${args.prNumber} not recorded`,
        });
        const failed = await deps.store.failTaskIfOwned(tx, task.id, args.token, failure);
        const owed = await match(failed)
          .returnType<Promise<boolean>>()
          .with({ kind: "failed" }, async () => {
            const recorded = await deps.owedEvents.record(tx, [
              buildCodingTaskFailedEvent({ taskId: task.id, reason: failure.reason }),
            ]);
            logRefused(task.id, refusedOf(recorded));
            return true;
          })
          .with({ kind: P.union("ours", "left", "not_found") }, async () => false)
          .exhaustive();
        return { result: err(exitOfFailure(failed, failure)), owed };
      })
      .with({ kind: "not_attachable" }, ({ status }) => {
        // The run holds the task at `pushed`, and every status a writer moves
        // it to from there can hold a PR.
        throw new Error(`coding task ${task.id} at ${status ?? "no row"} cannot hold a PR`);
      })
      .exhaustive();
  });
  if (recorded.owed) void deps.relay.wake();
  return recorded.result;

  /** The failure recorded, unless the attempt was aborted. */
  async function fail(failure: TaskFailure): Promise<Result<never, RunExit>> {
    if (signal.aborted) throw signal.reason;
    return failedExit(deps, args, failure);
  }
}

/** What an earlier attempt of this run committed, or null when none did. */
function recordedEarlier(
  task: Pick<CodingTaskRow, "status" | "claimedByRunId" | "failureReason">,
  token: string,
): Result<"advanced", RunExit> | null {
  if (task.claimedByRunId !== token) return null;
  return match(task.status)
    .returnType<Result<"advanced", RunExit> | null>()
    .with("pr_open", () => ok("advanced"))
    .with("failed", () =>
      task.failureReason === null ? null : err({ kind: "recorded", reason: task.failureReason }),
    )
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
        "cancelled",
      ),
      () => null,
    )
    .exhaustive();
}

function logRefused(taskId: string, refused: ReadonlyArray<unknown>): void {
  if (refused.length > 0) log.error({ taskId, refused }, "coding events refused");
}
