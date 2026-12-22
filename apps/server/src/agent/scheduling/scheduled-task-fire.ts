/**
 * `scheduled-task-fire` (design/scheduling.md → Fires → The fire function): one job
 * per `agent/scheduled-task.fire`, on a lane of one per task, which spares
 * lock waits; the rows carry correctness. It declares no idempotency key, so
 * its job id is the event id and a slot is one job. Its one activity runs the
 * fire's admission (`admit-scheduled-fire.ts`), which commits the inbound
 * with its owed `inbound/arrived`, and wakes the relay that publishes it.
 */

import { match } from "ts-pattern";
import { defineFunction } from "../../temporal/flow/define.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import {
  type AdmissionVerdict,
  type AdmitScheduledFireArgs,
  type AdmitScheduledFireDeps,
  admitScheduledFire,
} from "./admit-scheduled-fire.js";

export const scheduledTaskFireFunction = defineFunction({
  id: "scheduled-task-fire",
  trigger: "agent/scheduled-task.fire",
  workflowType: "scheduledTaskFireWorkflow",
  concurrency: { key: (data) => data.taskId, limit: 1 },
});

export interface ScheduledTaskFireActivities {
  /** The fire's committed verdict; a database error throws, for the activity's retry. */
  admitScheduledFire(args: AdmitScheduledFireArgs): Promise<AdmissionVerdict>;
}

export interface ScheduledTaskFireActivityDeps extends AdmitScheduledFireDeps {
  /** Publishes the arrival a dispatch owes. */
  relay: Pick<OwedEventRelay, "wake">;
}

export function createScheduledTaskFireActivities(
  deps: ScheduledTaskFireActivityDeps,
): ScheduledTaskFireActivities {
  return {
    admitScheduledFire: async (args) => {
      const verdict = await admitScheduledFire(deps, args);
      match(verdict)
        .with({ kind: "dispatched" }, () => void deps.relay.wake())
        .with({ kind: "skipped" }, { kind: "not_found" }, () => undefined)
        .exhaustive();
      return verdict;
    },
  };
}
