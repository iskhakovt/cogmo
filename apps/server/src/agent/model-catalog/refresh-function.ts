/**
 * The model catalog refresh: every six hours, and on
 * `model-catalog/refresh.requested` for an operator who wants a model that
 * shipped since the last tick. Both paths enqueue on the function's one lane,
 * so refreshes run one at a time, in arrival order, and neither is dropped.
 */
import { defineFunction } from "../../temporal/flow/define.js";

/** Minute 17 keeps it off the top of the hour, where the other crons cluster. */
export const MODEL_CATALOG_REFRESH_CRON = "17 */6 * * *";

export const modelCatalogRefresh = defineFunction({
  id: "model-catalog-refresh",
  trigger: "model-catalog/refresh.requested",
  workflowType: "modelCatalogRefreshWorkflow",
  concurrency: { limit: 1 },
  cron: { schedule: MODEL_CATALOG_REFRESH_CRON, paused: false },
});
