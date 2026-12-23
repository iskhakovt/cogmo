/**
 * `skill-venvs-reaper`'s run, the skills' daily clean-up: one reap of
 * unreachable skill dependencies and one purge of the egress log
 * (`deps-reaper-function.ts`).
 */

import { CancellationScope, proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import type {
  SkillDepsReaperActivities,
  SkillDepsReapSummary,
  SkillEgressPurge,
} from "./deps-reaper-function.js";

const { reapUnreachableSkillDeps } = proxyActivities<SkillDepsReaperActivities>({
  // A reaper container's exec gives up after a minute; its create and teardown are the rest.
  startToCloseTimeout: "10m",
  // A tick heartbeats every 10 s (`heartbeating`), so a dead worker shows within a minute.
  heartbeatTimeout: "1m",
  // Another tick fires tomorrow regardless; a transient sandbox failure today isn't retried for hours.
  retry: { maximumAttempts: 1 },
});

const { purgeSkillEgressLog } = proxyActivities<SkillDepsReaperActivities>({
  // A backlog that takes longer goes on in the next attempt: each batch commits.
  startToCloseTimeout: "10m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 3 },
});

/**
 * Both parts run to their end whatever the other does; then a failure of
 * either fails the run, and the run's cancellation goes before a failure.
 */
export async function skillVenvsReaperWorkflow(
  _args: CronArgs,
): Promise<{ deps: SkillDepsReapSummary; egressLog: SkillEgressPurge }> {
  const [deps, egressLog] = await Promise.allSettled([
    reapUnreachableSkillDeps(),
    purgeSkillEgressLog(),
  ]);
  if (deps.status === "fulfilled" && egressLog.status === "fulfilled") {
    return { deps: deps.value, egressLog: egressLog.value };
  }
  const reasons = [deps, egressLog].flatMap((part) =>
    part.status === "rejected" ? [part.reason] : [],
  );
  // A cancel that arrives with the last part's result reaches neither part.
  const scope = CancellationScope.current();
  if (scope.consideredCancelled) await scope.cancelRequested;
  throw reasons[0];
}
