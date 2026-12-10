/**
 * The weekly orphan run-branch sweep (`cleanup-orphan-run-branches.ts`): the
 * cron's fan-out, one event per repo, and each repo's sweep.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { readActivityFailure } from "../../temporal/activity-failure.js";
import type { FlowActivities } from "../../temporal/flow/activities.js";
import { cronTriggerId } from "../../temporal/flow/cron.workflow.js";
import type { CronArgs, FlowEventOf } from "../../temporal/flow/types.js";
import type {
  RunBranchSweepActivities,
  RunBranchSweepPlan,
} from "./cleanup-orphan-run-branches.js";
import { RunBranchSweepErrorSchema } from "./run-branch-sweep-error.js";

const { listRunBranchSweepRepos } = proxyActivities<RunBranchSweepActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 3 },
});

// A network failure, a 5xx or a rate limit is retried with backoff before the sweep gives up on it;
// a missing identity or a 4xx fails at once (`SWEEP_ERRORS`).
const { planRunBranchSweep } = proxyActivities<RunBranchSweepActivities>({
  startToCloseTimeout: "5m",
  // A plan heartbeats every 10 s (`heartbeating`), so a dead worker shows within a minute.
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 5 },
});

const { deleteRunBranch } = proxyActivities<RunBranchSweepActivities>({
  startToCloseTimeout: "5m",
  retry: { maximumAttempts: 5 },
});

const { emit } = proxyActivities<FlowActivities>({
  startToCloseTimeout: "30s",
  retry: { initialInterval: "1s", maximumInterval: "30s", maximumAttempts: Infinity },
});

export async function runBranchSweepCronWorkflow(
  args: CronArgs,
): Promise<{ repos: number; fanOut: number }> {
  const repoIds = await listRunBranchSweepRepos();
  if (repoIds.length === 0) return { repos: 0, fanOut: 0 };
  const trigger = cronTriggerId(args.functionId);
  await emit(
    repoIds.map((repoId) => ({
      name: "coding/run-branch-sweep/repo",
      id: `${trigger}:${args.functionId}:fan-out-${repoId}`,
      data: { repoId },
    })),
  );
  return { repos: repoIds.length, fanOut: repoIds.length };
}

export interface RunBranchSweepSummary {
  repoId: string;
  deleted: number;
  skipped: number;
  /** Stale refs past `MAX_DELETES_PER_RUN`, left to the next run. */
  deferred: number;
  errors: number;
}

/**
 * A plan that fails, out of attempts or at once, fails the run: the repo
 * goes unswept this week, and the run's failure names why.
 */
export async function runBranchSweepRepoWorkflow(
  event: FlowEventOf<"coding/run-branch-sweep/repo">,
): Promise<RunBranchSweepSummary> {
  const { repoId } = event.data;
  const planned = await planRunBranchSweep(repoId);
  // Every failure is thrown, so the outcome's error side is empty.
  const plan = planned.ok ? planned.value : planned.error;
  return match(plan)
    .with({ kind: P.union("repo_gone", "unparseable_remote") }, () => ({
      repoId,
      deleted: 0,
      skipped: 0,
      deferred: 0,
      errors: 0,
    }))
    .with({ kind: "planned" }, (plan) => deleteStale(repoId, plan))
    .exhaustive();
}

async function deleteStale(
  repoId: string,
  plan: Extract<RunBranchSweepPlan, { kind: "planned" }>,
): Promise<RunBranchSweepSummary> {
  let deleted = 0;
  let errors = 0;
  for (const taskId of plan.stale) {
    try {
      const outcome = await deleteRunBranch({ repoId, taskId, remoteDigest: plan.remoteDigest });
      // Every failure is thrown, so the outcome's error side is empty.
      const done = outcome.ok ? outcome.value : outcome.error;
      match(done)
        .with({ kind: "deleted" }, () => deleted++)
        // The repo's row went, or its remote changed, after the plan: the next week's run re-plans.
        .with(
          { kind: P.union("repo_gone", "unparseable_remote", "remote_changed") },
          ({ kind }) => {
            log.warn("sweep-repo: delete-ref found no remote — continuing", {
              repoId,
              taskId,
              kind,
            });
            errors++;
          },
        )
        .exhaustive();
    } catch (error) {
      // One bad ref doesn't block the rest of this week's sweep; the next
      // week's picks it up again.
      const failure = readActivityFailure(error, RunBranchSweepErrorSchema);
      log.warn("sweep-repo: delete-ref failed — continuing", {
        repoId,
        taskId,
        failure: failure.kind,
      });
      errors++;
    }
  }
  const summary = { repoId, deleted, skipped: plan.skipped, deferred: plan.deferred, errors };
  log.info("sweep-repo done", { ...summary });
  return summary;
}
