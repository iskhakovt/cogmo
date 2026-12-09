/**
 * `skill-cron-fire`'s run: one fire of a scheduled skill (`cron-fire.ts`), on
 * the skill's lane. A rejection a retry may clear is retried, then skipped; a
 * failure the activity threw fails the run after its retries, which the lane
 * reports. Either end first fences the fire's key, so an attempt still
 * preparing its run replays the skip instead of running.
 */

import { log, proxyActivities } from "@temporalio/workflow";
import { match } from "ts-pattern";
import { readActivityFailure } from "../temporal/activity-failure.js";
import type { FlowEventOf } from "../temporal/flow/types.js";
import type { SkillCronFireActivities, SkillCronFireArgs, SkillCronSkip } from "./cron-fire.js";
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

const { fenceSkillCronFire } = proxyActivities<SkillCronFireActivities>({
  // One keyed insert; a failure after these attempts fails the run.
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 5 },
});

/** Fence the fire's key with its skip; a run already under it stays. */
async function fence(args: SkillCronFireArgs, skip: SkillCronSkip): Promise<void> {
  const fenced = await fenceSkillCronFire({ ...args, ...skip });
  if (fenced.kind === "recovered") {
    log.warn("skill cron fire ended with a run under its key", { ...args, runId: fenced.runId });
  }
}

async function dispatch(args: SkillCronFireArgs): Promise<SkillCronFireResult> {
  try {
    const outcome = await dispatchSkillCronFire(args);
    // Every error is thrown, so the outcome's error side is empty.
    return outcome.ok ? outcome.value : outcome.error;
  } catch (error) {
    return match(readActivityFailure(error, SkillCronFireErrorSchema))
      .returnType<Promise<SkillCronFireResult>>()
      .with({ kind: "wasm_packages_unavailable" }, async ({ detail }) => {
        await fence(args, { reason: "wasm_packages_unavailable", detail });
        return { status: "skipped", reason: "wasm_packages_unavailable", detail };
      })
      .with({ kind: "internal" }, async () => {
        await fence(args, { reason: "handler_failed" });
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
