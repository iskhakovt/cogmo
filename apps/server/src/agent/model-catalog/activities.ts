/**
 * The model catalog refresh as an activity. The refresh installs the catalog
 * in the process that ran it, the worker inside `cogmo serve`; a process that
 * didn't run it installs the stored row at its next boot.
 */
import type { Result } from "neverthrow";
import type { Logger } from "pino";
import { match } from "ts-pattern";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import type { ModelCatalogRefreshError, ModelCatalogRefreshed } from "./refresh-model-catalog.js";

export interface ModelCatalogActivities {
  refreshModelCatalog(): Promise<ActivityOutcome<ModelCatalogRefreshed, never>>;
}

export interface ModelCatalogActivityDeps {
  refresh: () => Promise<Result<ModelCatalogRefreshed, ModelCatalogRefreshError>>;
  log: Pick<Logger, "info" | "warn">;
}

export function createModelCatalogActivities(
  deps: ModelCatalogActivityDeps,
): ModelCatalogActivities {
  return {
    // An unavailable source covers a network blip or an upstream 5xx; a
    // rejected one returns the same bytes when refetched.
    refreshModelCatalog: resultActivity(() => refreshAndReport(deps), {
      unavailable: "retryable",
      rejected: "non_retryable",
    }),
  };
}

async function refreshAndReport(
  deps: ModelCatalogActivityDeps,
): Promise<Result<ModelCatalogRefreshed, ModelCatalogRefreshError>> {
  const result = await deps.refresh();
  if (result.isErr()) return result;
  const refreshed = result.value;
  match(refreshed.openRouter)
    .with({ kind: "failed" }, () =>
      deps.log.warn(
        refreshed,
        "model catalog refreshed without OpenRouter's model list — keeping whatever openrouter/ entries the previous catalog held",
      ),
    )
    .with({ kind: "off" }, { kind: "refreshed" }, () =>
      deps.log.info(refreshed, "model catalog refreshed"),
    )
    .exhaustive();
  return result;
}
