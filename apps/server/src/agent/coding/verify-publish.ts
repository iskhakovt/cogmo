/**
 * The verify run's publishing activities (design/coding-delegation.md →
 * Activities): `commitAndPush`, the passed tree committed and the task's
 * branch pushed from the run's container under the task watch; `markPushed`,
 * `verifying → pushed` with `coding/task/pushed` owed; and `recordPrOpened`,
 * the opened PR attached to the task and `pushed → pr_open` with
 * `coding/task/pr-opened` owed. Push output and GitHub's messages stay on the
 * row; only the tip's sha and the PR's number leave an activity.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import {
  buildCodingTaskFailedEvent,
  buildCodingTaskPrOpenedEvent,
  buildCodingTaskPushedEvent,
} from "../../inngest/events.js";
import { logger } from "../../logger.js";
import { askpassMaterialsFor } from "../../sandbox/askpass.js";
import type { SandboxClient, SandboxSession, SandboxSessionState } from "../../sandbox/index.js";
import { refusedOf } from "../../temporal/store/index.js";
import { describeError } from "../../util/describe-error.js";
import { loadTaskAndRepo } from "./coding-run.js";
import { commitAuthorFor, runCommitAndPush } from "./commit-push.js";
import {
  exitOfFailure,
  exitOfLeft,
  failedExit,
  type OwnedWriteDeps,
  type RunOwner,
} from "./fail-owned-task.js";
import { type GitHubDeps, getPullRequest, parseRemoteUrl } from "./open-pr.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import type { RunExit } from "./run-exit.js";
import { type CodingTaskRow, leftRow } from "./store/index.js";
import { maskTaskFailure } from "./task-failure.js";
import { CONTAINER_NOT_LIVE, liveRunContainer, WORKTREE_DIR_IN_CONTAINER } from "./task-sandbox.js";
import { watchedWork } from "./task-watch.js";
import type { TaskFailure } from "./types.js";

const log = logger.child({ component: "coding.verify-publish" });

const SHA = /^[0-9a-f]{40}$/;

export interface CommitAndPushDeps extends OwnedWriteDeps, RepoIdentityDeps {
  sandbox: Pick<SandboxClient, "tryResumeByTaskId">;
  /** Host root of the per-task askpass dirs, mounted in the run's container. */
  askpassBaseDir: string;
}

export interface CommitAndPushArgs extends RunOwner {
  /** The container the run created, with the askpass dir mounted. */
  state: SandboxSessionState;
}

type Pushed = { kind: "landed"; branchSha: string } | { kind: "failed"; failure: TaskFailure };

/**
 * The `commitAndPush` activity. A clean tree (`nothing_to_commit`, a re-run
 * of a pushed task) publishes the tip HEAD names. The PAT reaches git through
 * the mounted askpass dir, never as an argument.
 */
export async function commitAndPush(
  deps: CommitAndPushDeps,
  args: CommitAndPushArgs,
  bounds: { cancellation: AbortSignal; intervalMs: number },
): Promise<Result<{ branchSha: string }, RunExit>> {
  const { task, repo } = await loadTaskAndRepo(deps, args.taskId);
  const assignment = task.worktreeAssignment;
  // The plan run allocated it; the claim's pass reached verify through it.
  if (assignment === null) throw new Error(`coding task ${args.taskId} has no worktree`);
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr()) return failedExit(deps, args, identity.error);
  const askpass = askpassMaterialsFor(deps.askpassBaseDir, args.taskId);
  const watched = await watchedWork(
    deps,
    { ...args, live: ["verifying"] },
    bounds,
    async (signal): Promise<Pushed | { kind: "not_live" }> => {
      const container = await liveRunContainer(deps.sandbox, args.taskId, args.state);
      if (container === null) return { kind: "not_live" };
      const commit = await runCommitAndPush({
        container,
        worktreeDir: WORKTREE_DIR_IN_CONTAINER,
        branch: assignment.branch,
        commitMessage: task.goal,
        signingKeyPath: askpass.signingKeyPath,
        askpassEnv: askpass.env,
        author: commitAuthorFor(identity.value),
        signal,
      });
      return match(commit)
        .returnType<Promise<Pushed>>()
        .with({ kind: "pushed" }, async ({ commitSha }) => ({
          kind: "landed",
          // An unread sha after the push is read again, as a clean tree's is.
          branchSha: SHA.test(commitSha) ? commitSha : await readHeadSha(container, signal),
        }))
        .with({ kind: "nothing_to_commit" }, async () => ({
          kind: "landed",
          branchSha: await readHeadSha(container, signal),
        }))
        .with({ kind: "branch_conflict" }, async ({ output }) => ({
          kind: "failed",
          failure: { reason: "branch_conflict", detail: output },
        }))
        .with({ kind: "auth_failed" }, async ({ output }) => ({
          kind: "failed",
          failure: { reason: "auth_failed", detail: output },
        }))
        .with({ kind: "failed" }, async ({ output }) => ({
          kind: "failed",
          failure: { reason: "push_failed", detail: output },
        }))
        .with({ kind: "aborted" }, () => {
          // `watchedWork` returns the watch's exit or throws Temporal's
          // cancellation for any abort; an abort with neither is a bug.
          throw new Error("commit and push aborted with no abort signalled");
        })
        .exhaustive();
    },
  );
  if (watched.isErr()) return err(watched.error);
  return match(watched.value)
    .returnType<Promise<Result<{ branchSha: string }, RunExit>>>()
    .with({ kind: "landed" }, async ({ branchSha }) => ok({ branchSha }))
    .with({ kind: "failed" }, ({ failure }) => failedExit(deps, args, failure))
    .with({ kind: "not_live" }, () => failedExit(deps, args, CONTAINER_NOT_LIVE))
    .exhaustive();
}

/** HEAD's sha in the worktree, under the caps `runGit` puts on the same command. */
async function readHeadSha(
  container: Pick<SandboxSession, "execStreaming">,
  signal: AbortSignal,
): Promise<string> {
  const handle = await container.execStreaming(["git", "rev-parse", "HEAD"], {
    workingDir: WORKTREE_DIR_IN_CONTAINER,
    timeoutMs: 60_000,
    idleTimeoutMs: 30_000,
    signal,
  });
  try {
    const chunks: Buffer[] = [];
    const drain = (async () => {
      for await (const _ of handle.stderr) {
        // Drained against backpressure.
      }
    })();
    for await (const chunk of handle.stdout) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const { exitCode } = await handle.wait();
    await drain;
    const sha = Buffer.concat(chunks).toString("utf8").trim();
    // An empty sha would be published as the tip.
    if (exitCode !== 0 || !SHA.test(sha)) {
      throw new Error(`git rev-parse HEAD failed (exit ${exitCode})`);
    }
    return sha;
  } finally {
    await handle.dispose();
  }
}

export interface MarkPushedArgs extends RunOwner {
  /** The tip `commitAndPush` published. */
  branchSha: string;
}

/**
 * The `markPushed` activity: `verifying → pushed` under the run's token, with
 * `pushed-<taskId>` owed. `pushed` under the same token is an earlier
 * attempt's commit, so a repeat reads it as its own success.
 */
export async function markPushed(
  deps: OwnedWriteDeps,
  args: MarkPushedArgs,
): Promise<Result<"advanced", RunExit>> {
  const marked = await deps.runInTx(async (tx) => {
    const moved = await deps.store.transitionTaskStatus(tx, args.taskId, "verifying", "pushed", {
      claimant: args.token,
    });
    return match(moved)
      .returnType<Promise<Result<"advanced", RunExit>>>()
      .with({ kind: "transitioned" }, async () => {
        const recorded = await deps.owedEvents.record(tx, [
          buildCodingTaskPushedEvent({ taskId: args.taskId, branchSha: args.branchSha }),
        ]);
        const refused = refusedOf(recorded);
        if (refused.length > 0) log.error({ taskId: args.taskId, refused }, "pushed refused");
        return ok("advanced");
      })
      .with({ kind: "stale", status: "pushed", claimedByRunId: args.token }, async () =>
        ok("advanced"),
      )
      .with({ kind: "stale" }, async ({ status }) => err(exitOfLeft(leftRow(status))))
      .with({ kind: "not_found" }, async (row) => err(exitOfLeft(row)))
      .exhaustive();
  });
  if (marked.isOk()) void deps.relay.wake();
  return marked;
}

export interface RecordPrOpenedDeps extends OwnedWriteDeps, RepoIdentityDeps, GitHubDeps {
  /** How long an attempt may take to start its write; under the activity's timeout. */
  recordPrOpenedDeadlineMs: number;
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
 * `credentials_unavailable`.
 *
 * A repeat whose earlier attempt committed returns that attempt's outcome,
 * the advance or the failure, before it asks GitHub again. An attempt that is
 * cancelled or past its own deadline throws the reason and starts no write:
 * after the deadline or a worker shutdown another attempt follows, and after a
 * cancel the workflow's exit records the failure.
 */
export async function recordPrOpened(
  deps: RecordPrOpenedDeps,
  args: RecordPrOpenedArgs,
  cancellation: AbortSignal,
): Promise<Result<"advanced", RunExit>> {
  const signal = AbortSignal.any([
    cancellation,
    AbortSignal.timeout(deps.recordPrOpenedDeadlineMs),
  ]);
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
      reason: "pr_open_failed",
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

  /** The failure recorded, unless the attempt is over and another may hold the task. */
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
