/** `sandbox-reaper`'s run: one reap (`reaper.ts`). */

import { proxyActivities } from "@temporalio/workflow";
import type { CronArgs } from "../temporal/flow/types.js";
import type { SandboxReaperActivities, SandboxReapOutcome } from "./reaper.js";

const { reapSandbox } = proxyActivities<SandboxReaperActivities>({
  startToCloseTimeout: "5m",
  // The reaper is purely cleanup: the next minute's tick picks up anything this one missed.
  retry: { maximumAttempts: 1 },
});

export function sandboxReaperWorkflow(_args: CronArgs): Promise<SandboxReapOutcome> {
  return reapSandbox();
}
