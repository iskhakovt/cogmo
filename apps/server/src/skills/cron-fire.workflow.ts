/**
 * `skill-cron-fire`'s run: one fire of a scheduled skill (`cron-fire.ts`), on
 * the skill's lane. A rejection a retry may clear is retried, then skipped; a
 * failure the activity threw fails the run after its retries, which the lane
 * reports.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import { readActivityFailure } from "../temporal/activity-failure.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { SkillCronFireActivities, SkillCronFireArgs } from "./cron-fire.js";
import { SkillCronFireErrorSchema, type SkillCronFireResult } from "./cron-fire-outcome.js";

const { dispatchSkillCronFire } = proxyActivities<SkillCronFireActivities>({
  // A run may wait at `started` up to the sweeper's 15 minutes (worker init,
  // populate, the pool's queue), then run up to the manifest's 600 s wall
  // clock and its 60 s grace, then finish. A retry that waits out a run in
  // flight may also wait for the sweeper's 5-minute tick to close it.
  startToCloseTimeout: "35m",
  heartbeatTimeout: "1m",
  // 15 s, then 30 s: room for a CDN or a sandbox transient to clear before
  // the fire is skipped or failed.
  retry: { initialInterval: "15s", backoffCoefficient: 2, maximumAttempts: 3 },
});

async function dispatch(args: SkillCronFireArgs): Promise<SkillCronFireResult> {
  try {
    const outcome = await dispatchSkillCronFire(args);
    // Every error is thrown, so the outcome's error side is empty.
    return outcome.ok ? outcome.value : outcome.error;
  } catch (error) {
    return match(readActivityFailure(error, SkillCronFireErrorSchema))
      .with({ kind: "wasm_packages_unavailable" }, ({ detail }) => ({
        status: "skipped" as const,
        reason: "wasm_packages_unavailable" as const,
        detail,
      }))
      .with({ kind: "internal" }, () => {
        throw error;
      })
      .exhaustive();
  }
}

export async function skillCronFireWorkflow(
  event: FlowEventOf<"skills/cron.fire">,
): Promise<SkillCronFireResult> {
  const { skillId, skillName, scheduledFor } = event.data;
  const result = await dispatch({ skillId, skillName, scheduledFor });
  const context = { skillId, skillName, scheduledFor };
  match(result)
    .with({ status: "skipped" }, ({ reason, detail }) =>
      log.warn("skill cron fire skipped", { ...context, reason, detail }),
    )
    .with({ status: "completed" }, ({ runId, runStatus }) =>
      log.info("skill cron fire dispatched", { ...context, runId, runStatus }),
    )
    .exhaustive();
  return result;
}
