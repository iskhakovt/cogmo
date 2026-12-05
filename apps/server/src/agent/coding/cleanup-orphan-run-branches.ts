/**
 * Weekly safety-net sweep of orphan `cogmo/run/*` refs on the GitHub
 * remote. Event-driven cleanup (`cleanup-run-branch.ts`) deletes refs
 * immediately on `coding/task/pr-opened` and keeps them on
 * `coding/task/failed`; this sweep deletes the kept refs once their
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
 *      its own, with its own retries.
 *
 * Stale criterion: an absent row (deleted, or a foreign ref), or a
 * terminal row whose retention clock — `plan_approved_at`, else
 * `created_at` — is older than 7 days. A failed task's ref is the only copy
 * of its work on git-remote, so the window is the user's time to fetch it.
 */

import { RequestError } from "@octokit/request-error";
import { Octokit } from "@octokit/rest";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { describeResolveIdentityError, resolveGitHubIdentity } from "../../secrets/github.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import { defineFunction } from "../../temporal/flow/define.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import { runBranchFor } from "./git-as-transport.js";
import { parseRemoteUrl } from "./open-pr.js";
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
  octokitFactory?: (pat: string) => Octokit;
  /** Override for tests. Defaults to `() => new Date()`. */
  now?: () => Date;
}

/** A repo's remote, and the identity name its token is stored under: no secret. */
export interface RunBranchRemote {
  owner: string;
  repo: string;
  identityName: string;
}

/** What one repo's sweep will do: the stale refs to delete, by task id, and how many it keeps. */
export type RunBranchSweepPlan =
  | { kind: "repo_gone" }
  | { kind: "unparseable_remote" }
  | { kind: "planned"; remote: RunBranchRemote; stale: string[]; skipped: number };

export interface RunBranchSweepActivities {
  listRunBranchSweepRepos(): Promise<string[]>;
  planRunBranchSweep(repoId: string): Promise<RunBranchSweepPlan>;
  deleteRunBranch(args: { remote: RunBranchRemote; taskId: string }): Promise<void>;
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
    planRunBranchSweep: (repoId) =>
      deps === null
        ? Promise.resolve({ kind: "repo_gone" })
        : heartbeating(() => planRunBranchSweep(deps, repoId)),
    deleteRunBranch: async (args) => {
      if (deps === null) throw new Error("run-branch sweep: coding is not configured");
      await deleteRunBranch(deps, args);
    },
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
): Promise<RunBranchSweepPlan> {
  const now = (deps.now ?? (() => new Date()))();
  const row = await deps.runInTx((tx) => deps.store.getRepoById(tx, repoId));
  // Deleted between the cron's listing and this sweep: the next week's sweep skips it.
  if (!row) return { kind: "repo_gone" };
  const parsed = parseRemoteUrl(row.remoteUrl);
  if (!parsed) {
    log.warn({ repoId, remoteUrl: row.remoteUrl }, "sweep-repo: cannot parse remote");
    return { kind: "unparseable_remote" };
  }
  const remote: RunBranchRemote = { ...parsed, identityName: row.identityName };
  const octokit = await githubClient(deps, remote.identityName);

  // `octokit.paginate` walks all pages — defensive against repos with
  // >30 (or >100) orphan run-branches that would otherwise be partially
  // swept and leak over time. Carry only the task id forward; the full
  // ref shape `heads/cogmo/run/<task-id>` is reconstructed via
  // `runBranchFor` at the delete for symmetry with `cleanup-run-branch.ts`.
  const refs = await octokit.paginate(octokit.git.listMatchingRefs, {
    owner: remote.owner,
    repo: remote.repo,
    ref: RUN_BRANCH_REF_PREFIX,
    per_page: 100,
  });
  const taskIds = refs.map((r) => r.ref.replace(/^refs\/heads\/cogmo\/run\//, ""));
  if (taskIds.length === 0) return { kind: "planned", remote, stale: [], skipped: 0 };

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
  const stale = taskIds.filter(isStale);
  return { kind: "planned", remote, stale, skipped: taskIds.length - stale.length };
}

/** Delete one run branch. A ref already gone (GitHub's 404 or 422) is deleted. */
async function deleteRunBranch(
  deps: CleanupOrphanRunBranchesDeps,
  args: { remote: RunBranchRemote; taskId: string },
): Promise<void> {
  const { remote, taskId } = args;
  const ref = `heads/${runBranchFor(taskId)}`;
  const taskLog = log.child({ taskId, ref });
  const octokit = await githubClient(deps, remote.identityName);
  try {
    await octokit.git.deleteRef({ owner: remote.owner, repo: remote.repo, ref });
    taskLog.info({ repo: remote.repo }, "swept orphan run-branch");
  } catch (err) {
    if (err instanceof RequestError && (err.status === 404 || err.status === 422)) {
      taskLog.info({ status: err.status }, "run-branch already gone");
      return;
    }
    throw err;
  }
}

async function githubClient(
  deps: CleanupOrphanRunBranchesDeps,
  identityName: string,
): Promise<Octokit> {
  const identity = await deps.runInTx((tx) =>
    resolveGitHubIdentity(tx, deps.secretsStore, identityName),
  );
  if (identity.isErr()) throw new Error(describeResolveIdentityError(identity.error));
  const { pat } = identity.value;
  return deps.octokitFactory?.(pat) ?? new Octokit({ auth: pat });
}
