/**
 * The refresh's declaration: both paths on one unkeyed lane, the Schedule
 * running. `activities.test.ts` pins its activity, and
 * `refresh.integration.test.ts` runs it on the flow layer.
 */
import { describe, expect, it } from "vitest";
import { MODEL_CATALOG_REFRESH_CRON, modelCatalogRefresh } from "./refresh-function.js";

describe("modelCatalogRefresh", () => {
  it("runs on its cron and on an operator's request, one at a time on one lane", () => {
    expect(modelCatalogRefresh).toMatchObject({
      id: "model-catalog-refresh",
      workflowType: "modelCatalogRefreshWorkflow",
      trigger: "model-catalog/refresh.requested",
      lane: { scope: "model-catalog-refresh", limit: 1, key: null },
      debounce: null,
      cancelOn: null,
      idempotency: null,
      cron: { schedule: MODEL_CATALOG_REFRESH_CRON, paused: false },
    });
  });
});
