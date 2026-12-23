/**
 * One run of the model catalog refresh, for a cron tick or an operator's
 * request alike (`refresh-function.ts`). A rejected source fails the run
 * without a retry; the lane reports it.
 */
import { proxyActivities } from "@temporalio/workflow";
import type { ModelCatalogActivities } from "./activities.js";

const { refreshModelCatalog } = proxyActivities<ModelCatalogActivities>({
  // Two concurrent fetches bounded at 60 s each, then one transaction. Short
  // enough that a worker dying mid-refresh shows without a heartbeat.
  startToCloseTimeout: "3m",
  // Three retries, spaced for an upstream 5xx to clear.
  retry: { initialInterval: "10s", maximumAttempts: 4 },
});

export async function modelCatalogRefreshWorkflow(): Promise<void> {
  await refreshModelCatalog();
}
