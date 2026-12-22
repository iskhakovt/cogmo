/** A workflow whose every task fails until it receives `fix`, for the stalled-workflows test. */

import { defineSignal, setHandler } from "@temporalio/workflow";

export const fixSignal = defineSignal("fix");

export async function stalledTestWorkflow(): Promise<void> {
  let fixed = false;
  setHandler(fixSignal, () => {
    fixed = true;
  });
  // Not a `TemporalFailure`, so it fails the workflow task and not the workflow.
  if (!fixed) throw new Error("planned workflow task failure");
}
