/**
 * `cooldown-lapse-wake` (design/turn-batching.md → After a failure): one run
 * per `conversation/cooldown/lapse-armed`, that is per epoch, which wakes the
 * conversation's pending rows once the cooldown it was armed for lapses
 * (`cooldown-lapse-wake.workflow.ts`). The lane is keyed on the epoch, so it
 * holds nothing of the conversation; it exists to report the run's failure.
 */

import { defineFunction } from "../temporal/flow/define.js";
import {
  type CheckCooldownLapseArgs,
  type CheckCooldownLapseDeps,
  type CooldownLapse,
  checkCooldownLapse,
} from "./conversation/check-cooldown-lapse.js";

export const cooldownLapseWakeFunction = defineFunction({
  id: "cooldown-lapse-wake",
  trigger: "conversation/cooldown/lapse-armed",
  workflowType: "cooldownLapseWakeWorkflow",
  concurrency: {
    scope: "cooldown-lapse",
    key: (data) => `${data.conversationId}:${data.epoch}`,
    limit: 1,
  },
});

export interface CooldownLapseWakeActivities {
  checkCooldownLapse(args: CheckCooldownLapseArgs): Promise<CooldownLapse>;
}

export function createCooldownLapseWakeActivities(
  deps: CheckCooldownLapseDeps,
): CooldownLapseWakeActivities {
  return { checkCooldownLapse: (args) => checkCooldownLapse(deps, args) };
}
