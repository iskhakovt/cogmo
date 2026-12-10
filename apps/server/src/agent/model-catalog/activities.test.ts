/**
 * The refresh's activity: which failures burn retries, and what it logs.
 * `refresh-model-catalog.test.ts` pins the use case.
 */
import { ApplicationFailure } from "@temporalio/common";
import { err, ok } from "neverthrow";
import type { Logger } from "pino";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { createModelCatalogActivities } from "./activities.js";
import type { ModelCatalogRefreshed } from "./refresh-model-catalog.js";

function mockLog() {
  return mock<Pick<Logger, "info" | "warn">>();
}

const refreshed: ModelCatalogRefreshed = {
  models: 3_180,
  fetchedAt: "2026-09-28T06:17:00.000Z",
  added: ["claude-sonnet-5-5"],
  addedCount: 1,
  openRouter: { kind: "refreshed", models: 451 },
};

describe("refreshModelCatalog", () => {
  it("runs the refresh once, logs it, and returns its summary", async () => {
    const refresh = vi.fn(async () => ok(refreshed));
    const log = mockLog();
    const { refreshModelCatalog } = createModelCatalogActivities({ refresh, log });

    const { added: _names, ...summary } = refreshed;
    await expect(refreshModelCatalog()).resolves.toEqual({ ok: true, value: summary });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(refreshed, "model catalog refreshed");
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("fails retryably when upstream is unavailable", async () => {
    const error = { kind: "unavailable", message: "https://registry.test returned 502" } as const;
    const log = mockLog();
    const { refreshModelCatalog } = createModelCatalogActivities({
      refresh: async () => err(error),
      log,
    });

    const failure = await refreshModelCatalog().catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure).toMatchObject({
      type: "unavailable",
      nonRetryable: false,
      details: [{ kind: "unavailable" }],
    });
    expect(log.warn).toHaveBeenCalledWith({ error }, "model catalog refresh failed");
  });

  it("fails without retrying when upstream sends an unusable registry", async () => {
    const error = {
      kind: "rejected",
      message: "the LiteLLM registry is not a JSON object",
    } as const;
    const log = mockLog();
    const { refreshModelCatalog } = createModelCatalogActivities({
      refresh: async () => err(error),
      log,
    });

    const failure = await refreshModelCatalog().catch((e: unknown) => e);

    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure).toMatchObject({
      type: "rejected",
      nonRetryable: true,
      details: [{ kind: "rejected" }],
    });
    expect(log.warn).toHaveBeenCalledWith({ error }, "model catalog refresh failed");
  });

  it("warns, and succeeds, when only OpenRouter's list failed", async () => {
    const degraded: ModelCatalogRefreshed = {
      ...refreshed,
      openRouter: {
        kind: "failed",
        error: { kind: "unavailable", message: "https://openrouter.ai/api/v1/models returned 503" },
        carried: 451,
      },
    };
    const log = mockLog();
    const { refreshModelCatalog } = createModelCatalogActivities({
      refresh: async () => ok(degraded),
      log,
    });

    // The result is in workflow history: the failure's kind, without its text.
    await expect(refreshModelCatalog()).resolves.toEqual({
      ok: true,
      value: {
        models: refreshed.models,
        fetchedAt: refreshed.fetchedAt,
        addedCount: refreshed.addedCount,
        openRouter: { kind: "failed", error: { kind: "unavailable" }, carried: 451 },
      },
    });
    expect(log.warn).toHaveBeenCalledWith(
      degraded,
      expect.stringMatching(/without OpenRouter's model list/),
    );
    expect(log.info).not.toHaveBeenCalled();
  });
});
