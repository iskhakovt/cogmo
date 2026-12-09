/**
 * Weekly safety-net sweep of orphan `cogmo/run/*` refs on the GitHub
 * remote. Event-driven cleanup (`cleanup-run-branch.ts`) deletes refs
 * immediately on `coding/task/pr-opened` and leaves a failed task's
 * ref in place; this sweep deletes those refs once their
 * retention passes, and catches anything that leaked — events that never
 * fired (host crashed between status set and event emit), drift between
 * the DB and the remote, manual pushes, etc.
 *
 * Shape (`cleanup-orphan-run-branches.workflow.ts`):
 *   1. A Schedule fires `runBranchSweepCronWorkflow` once a week
 *      (`0 4 * * 0` — Sun 04:00 UTC).
 *   2. It lists managed coding repos and emits one
 *      `coding/run-branch-sweep/repo` event per repo.
 *   3. Each event runs `runBranchSweepRepoWorkflow` on one lane, two at a
 *      time, so a many-repo fan-out doesn't blow GitHub's per-token budget.
 *      It plans the repo's sweep (list `cogmo/run/*` refs via octokit, join
 *      with `coding_tasks`), then deletes each stale ref in an activity of
 *      its own, with its own retries, at most `MAX_DELETES_PER_RUN` of them,
 *      oldest first; the next week's run takes the rest.
 *
 * A missing identity, or a 4xx GitHub won't answer differently, fails a plan
 * or a delete at once; a network failure, a 5xx or a rate limit is retried.
 *
 * Stale criterion: an absent row (deleted, or a foreign ref), or a
 * terminal row whose retention clock — `plan_approved_at`, else
 * `created_at` — is older than 7 days. A failed task's ref is the only copy
 * of its work on git-remote, so the window is the user's time to fetch it.
 */

import { createHmac } from "node:crypto";
import { RequestError } from "@octokit/request-error";
import { Octokit } from "@octokit/rest";
import { err, ok, type Result, ResultAsync } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { describeResolveIdentityError, resolveGitHubIdentity } from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import { defineFunction } from "../../temporal/flow/define.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import { describeError } from "../../util/describe-error.js";
import { isUuid } from "../../util/uuid.js";
import { runBranchFor } from "./git-as-transport.js";
import { parseRemoteUrl } from "./open-pr.js";
import type { RunBranchSweepError } from "./run-branch-sweep-error.js";
import { type CodingStore, isTerminalCodingTaskStatus } from "./store/index.js";

const log = logger.child({ component: "coding.cleanup-orphan-run-branches" });

/** How long a terminal task's ref stays: the time to fetch a failed task's work. */
const RETENTION_DAYS = 7;
const RETENTION_MS = RETENTION_DAYS * 24 * 60 * 60 * 1000;

/**
 * Prefix used by `git.listMatchingRefs` (relative to `refs/`) and by
 * `git.deleteRef` (same convention). The API returns full names of the
 * form `refs/heads/cogmo/run/<task-id>`; both endpoints want the same
 * `heads/cogmo/run/<task-id>` shape on input.
 */
const RUN_BRANCH_REF_PREFIX = "heads/cogmo/run/";

/**
 * The most stale refs one repo's run deletes. Each delete adds about six
 * events to the run's history, so 500 keep it near 3,000, well under the
 * server's limits.
 */
const MAX_DELETES_PER_RUN = 500;

const SWEEP_ERRORS = {
  identity_unavailable: "non_retryable",
  github_rejected: "non_retryable",
  github_unavailable: "retryable",
} as const;

export const runBranchSweepCronFunction = defineFunction({
  id: "coding-orphan-run-branch-sweep-cron",
  workflowType: "runBranchSweepCronWorkflow",
  cron: { schedule: "0 4 * * 0", paused: false },
});

export const runBranchSweepRepoFunction = defineFunction({
  id: "coding-orphan-run-branch-sweep-repo",
  trigger: "coding/run-branch-sweep/repo",
  workflowType: "runBranchSweepRepoWorkflow",
  concurrency: { limit: 2 },
});

export interface CleanupOrphanRunBranchesDeps {
  runInTx: Transactor;
  store: CodingStore;
  secretsStore: SecretsStore;
  /**
   * Keys the digest a plan names its remote by. Random per process, so a
   * reader of history cannot test a guessed remote against a digest; a plan
   * made before a restart reads `remote_changed` and the next run re-plans.
   */
  remoteDigestKey: Uint8Array;
  octokitFactory?: (pat: string) => Octokit;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

/** A repo's remote, and the identity name its token is stored under. */
interface RunBranchRemote {
  owner: string;
  repo: string;
  identityName: string;
}

/**
 * What one repo's sweep will do: the stale refs to delete this run, by task
 * id, oldest first; how many it keeps, a ref named for no task id among them;
 * and how many stale refs past the cap it leaves to the next run. The repo's
 * remote is resolved inside each activity, out of history; `remoteDigest`
 * names the remote the plan was made against, so a delete refuses a remote
 * that changed since.
 */
export type RunBranchSweepPlan =
  | { kind: "repo_gone" }
  | { kind: "unparseable_remote" }
  | { kind: "planned"; remoteDigest: string; stale: string[]; skipped: number; deferred: number };

/** What one delete did: a ref already gone counts as deleted. */
export type RunBranchDelete =
  | { kind: "deleted" }
  | { kind: "repo_gone" | "unparseable_remote" | "remote_changed" };

interface RunBranchDeleteArgs {
  repoId: string;
  taskId: string;
  remoteDigest: string;
}

/** Every failure is thrown (`SWEEP_ERRORS`), so no outcome carries an error. */
export interface RunBranchSweepActivities {
  listRunBranchSweepRepos(): Promise<string[]>;
  planRunBranchSweep(repoId: string): Promise<ActivityOutcome<RunBranchSweepPlan, never>>;
  deleteRunBranch(args: RunBranchDeleteArgs): Promise<ActivityOutcome<RunBranchDelete, never>>;
}

/** `deps` is null where coding is off: the cron then finds no repo to sweep. */
export function createRunBranchSweepActivities(
  deps: CleanupOrphanRunBranchesDeps | null,
): RunBranchSweepActivities {
  return {
    listRunBranchSweepRepos: async () =>
      deps === null
        ? []
        : (await deps.runInTx((tx) => deps.store.listRepos(tx))).map((repo) => repo.id),
    planRunBranchSweep: resultActivity(
      async (repoId: string): Promise<Result<RunBranchSweepPlan, RunBranchSweepError>> =>
        deps === null
          ? ok({ kind: "repo_gone" })
          : heartbeating(() => planRunBranchSweep(deps, repoId)),
      SWEEP_ERRORS,
    ),
    deleteRunBranch: resultActivity(async (args: RunBranchDeleteArgs) => {
      if (deps === null) throw new Error("run-branch sweep: coding is not configured");
      return deleteRunBranch(deps, args);
    }, SWEEP_ERRORS),
  };
}

/**
 * The repo's `cogmo/run/*` refs, judged stale or kept. The identity, PAT and
 * SSH key, is loaded here and never returned: activity results live in
 * workflow history in the clear.
 */
async function planRunBranchSweep(
  deps: CleanupOrphanRunBranchesDeps,
  repoId: string,
): Promise<Result<RunBranchSweepPlan, RunBranchSweepError>> {
  const now = (deps.now ?? (() => new Date()))();
  const remote = await loadRemote(deps, repoId);
  // Deleted between the cron's listing and this sweep: the next week's sweep skips it.
  if (remote.kind !== "remote") return ok(remote);
  const octokit = await githubClient(deps, remote.identityName);
  if (octokit.isErr()) return err(octokit.error);

  // `octokit.paginate` walks all pages — defensive against repos with
  // >30 (or >100) orphan run-branches that would otherwise be partially
  // swept and leak over time. Carry only the task id forward; the full
  // ref shape `heads/cogmo/run/<task-id>` is reconstructed via
  // `runBranchFor` at the delete for symmetry with `cleanup-run-branch.ts`.
  const client = octokit.value;
  const refs = await ResultAsync.fromPromise(
    client.paginate(client.git.listMatchingRefs, {
      owner: remote.owner,
      repo: remote.repo,
      ref: RUN_BRANCH_REF_PREFIX,
      per_page: 100,
    }),
    (e) => githubFailure(e, { repoId }),
  );
  if (refs.isErr()) return err(refs.error);
  // A suffix that is no task id is kept: it is no run branch of a task, and
  // its name stays out of the plan.
  const taskIds = refs.value
    .map((r) => r.ref.replace(/^refs\/heads\/cogmo\/run\//, ""))
    .filter(isUuid);
  const foreign = refs.value.length - taskIds.length;
  if (taskIds.length === 0) {
    return ok({
      kind: "planned",
      remoteDigest: remote.digest,
      stale: [],
      skipped: foreign,
      deferred: 0,
    });
  }

  // One query for every ref. The retention clock starts at approval: a run
  // branch carries work only from execute, which approval starts, so a
  // plan's wait at the gate does not eat into the time a failed task's work
  // stays fetchable. A task that never reached approval falls back to its
  // creation.
  const tasks = await deps.runInTx((tx) => deps.store.getTasksByIds(tx, taskIds));
  const tasksById = new Map(tasks.map((t) => [t.id, t] as const));
  const isStale = (taskId: string): boolean => {
    const task = tasksById.get(taskId);
    // No task row at all: deleted, or this ref came from a foreign source.
    if (!task) return true;
    // Non-terminal tasks are NEVER swept regardless of age — they may be
    // stuck pending approval; the user owns that.
    if (!isTerminalCodingTaskStatus(task.status)) return false;
    const retainedSince = task.planApprovedAt ?? task.createdAt;
    return now.getTime() - retainedSince.getTime() >= RETENTION_MS;
  };
  // Task ids are UUIDv7, so their order is their age.
  const stale = taskIds.filter(isStale).toSorted();
  const deferred = Math.max(0, stale.length - MAX_DELETES_PER_RUN);
  if (deferred > 0) {
    log.info({ repoId, deferred }, "sweep-repo: stale refs past the cap left to the next run");
  }
  return ok({
    kind: "planned",
    remoteDigest: remote.digest,
    stale: stale.slice(0, MAX_DELETES_PER_RUN),
    skipped: refs.value.length - stale.length,
    deferred,
  });
}

/**
 * Delete one run branch from the remote its plan was made against. A ref
 * already gone (GitHub's 404 or 422) is deleted.
 */
async function deleteRunBranch(
  deps: CleanupOrphanRunBranchesDeps,
  args: RunBranchDeleteArgs,
): Promise<Result<RunBranchDelete, RunBranchSweepError>> {
  const { repoId, taskId } = args;
  const remote = await loadRemote(deps, repoId);
  if (remote.kind !== "remote") return ok(remote);
  if (remote.digest !== args.remoteDigest) return ok({ kind: "remote_changed" });
  const ref = `heads/${runBranchFor(taskId)}`;
  const taskLog = log.child({ repoId, taskId, ref });
  const octokit = await githubClient(deps, remote.identityName);
  if (octokit.isErr()) return err(octokit.error);
  try {
    await octokit.value.git.deleteRef({ owner: remote.owner, repo: remote.repo, ref });
    taskLog.info({ repo: remote.repo }, "swept orphan run-branch");
    return ok({ kind: "deleted" });
  } catch (e) {
    if (e instanceof RequestError && (e.status === 404 || e.status === 422)) {
      taskLog.info({ status: e.status }, "run-branch already gone");
      return ok({ kind: "deleted" });
    }
    return err(githubFailure(e, { repoId, taskId }));
  }
}

/**
 * The repo's remote from its row, or why it has none to sweep. `digest`
 * stands for the remote and its identity in history without naming them.
 */
async function loadRemote(
  deps: CleanupOrphanRunBranchesDeps,
  repoId: string,
): Promise<
  | ({ kind: "remote"; digest: string } & RunBranchRemote)
  | { kind: "repo_gone" | "unparseable_remote" }
> {
  const row = await deps.runInTx((tx) => deps.store.getRepoById(tx, repoId));
  if (!row) return { kind: "repo_gone" };
  const parsed = parseRemoteUrl(row.remoteUrl);
  if (!parsed) {
    log.warn({ repoId, remoteUrl: row.remoteUrl }, "sweep-repo: cannot parse remote");
    return { kind: "unparseable_remote" };
  }
  const digest = createHmac("sha256", deps.remoteDigestKey)
    .update(JSON.stringify([row.remoteUrl, row.identityName]))
    .digest("hex");
  return { kind: "remote", digest, ...parsed, identityName: row.identityName };
}

async function githubClient(
  deps: CleanupOrphanRunBranchesDeps,
  identityName: string,
): Promise<Result<Octokit, RunBranchSweepError>> {
  const identity = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, identityName),
  );
  if (identity.isErr()) {
    log.warn(
      { identityName, error: describeResolveIdentityError(identity.error) },
      "sweep-repo: identity unavailable",
    );
    return err({ kind: "identity_unavailable" });
  }
  const { pat } = identity.value;
  return ok(deps.octokitFactory?.(pat) ?? new Octokit({ auth: pat }));
}

/**
 * A GitHub call's failure: a 4xx is `github_rejected`, except a 429 or a
 * 403 that is a rate limit (a `retry-after`, or no requests left), which with
 * a 5xx or a network failure is `github_unavailable`. The error's text is
 * logged here, with `ids`.
 */
function githubFailure(e: unknown, ids: Record<string, string>): RunBranchSweepError {
  log.warn({ ...ids, error: describeError(e) }, "sweep-repo: GitHub call failed");
  if (e instanceof RequestError && e.status >= 400 && e.status < 500 && !isRateLimit(e)) {
    return { kind: "github_rejected", status: e.status };
  }
  return { kind: "github_unavailable" };
}

function isRateLimit(e: RequestError): boolean {
  if (e.status === 429) return true;
  const headers = e.response?.headers ?? {};
  return (
    e.status === 403 &&
    (headers["retry-after"] !== undefined || headers["x-ratelimit-remaining"] === "0")
  );
}
