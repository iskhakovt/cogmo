/**
 * One run of the `coding-leftovers` Schedule, daily (design/coding-delegation.md
 * → Clean-up of ended tasks): settle the due clones one after another, then
 * tell the owner. A clone whose check is lost stays `waiting`, so the next run
 * takes it up. History holds task ids, outcomes and counts only.
 */

import { ActivityFailure, isCancellation, log, proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../../temporal/flow/types.js";
import type { LeftoverOutcome } from "./clean-coding-leftover.js";
import type { CodingLeftoverActivities } from "./leftover-activities.js";

const { listDueCodingLeftovers, tellCodingLeftovers } = proxyActivities<CodingLeftoverActivities>({
  startToCloseTimeout: "1 minute",
  retry: { maximumAttempts: 3 },
});

const { cleanCodingLeftover } = proxyActivities<CodingLeftoverActivities>({
  startToCloseTimeout: "30 minutes",
  heartbeatTimeout: "1 minute",
  retry: { maximumAttempts: 1 },
});

/** Clones per run; the ones checked longest ago come first. */
const CLONES_PER_RUN = 20;

export async function codingLeftoversWorkflow(
  _args: CronArgs,
): Promise<{ outcomes: Array<LeftoverOutcome | "lost">; told: number }> {
  const outcomes: Array<LeftoverOutcome | "lost"> = [];
  for (const taskId of await listDueCodingLeftovers({ limit: CLONES_PER_RUN })) {
    outcomes.push(await settle(taskId));
  }
  return { outcomes, told: await tellCodingLeftovers() };
}

async function settle(taskId: string): Promise<LeftoverOutcome | "lost"> {
  try {
    return await cleanCodingLeftover({ taskId });
  } catch (error) {
    if (isCancellation(error) || !(error instanceof ActivityFailure)) throw error;
    log.warn("a clone's check was lost; the next run takes it up", { taskId });
    return "lost";
  }
}
