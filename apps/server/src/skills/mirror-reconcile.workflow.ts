/** `skills-mirror-reconcile`'s run: one reconcile of the skills remote (`mirror-reconcile.ts`). */

import { proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import type {
  MirrorReconcileOutcome,
  SkillsMirrorReconcileActivities,
} from "./mirror-reconcile.js";

const { reconcileSkillsMirror } = proxyActivities<SkillsMirrorReconcileActivities>({
  // Each remote call gives up after a minute; a reconcile makes at most three.
  startToCloseTimeout: "5m",
  // A tick heartbeats every 10 s (`heartbeating`), so a dead worker shows within a minute.
  heartbeatTimeout: "1m",
  // A failed tick leaves the mirror state as it was; the next one, 10 min later, repeats it.
  retry: { maximumAttempts: 1 },
});

export function skillsMirrorReconcileWorkflow(_args: CronArgs): Promise<MirrorReconcileOutcome> {
  return reconcileSkillsMirror();
}
