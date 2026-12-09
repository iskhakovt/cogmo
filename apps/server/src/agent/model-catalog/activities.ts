/**
 * The model catalog refresh as an activity. The refresh installs the catalog
 * in the process that ran it, the worker inside `cogmo serve`; a process that
 * didn't run it installs the stored row at its next boot.
 */
import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match } from "ts-pattern";
import { type ActivityOutcome, resultActivity } from "../../temporal/activity.js";
import type {
  ModelCatalogRefreshError,
  ModelCatalogRefreshed,
  OpenRouterOutcome,
} from "./refresh-model-catalog.js";

/**
 * A refresh's failure as workflow history holds it: the kind. Its text (a
 * source's URL, a fetch error, a parse diagnostic) goes to the worker's log.
 */
type RefreshFailure = { kind: ModelCatalogRefreshError["kind"] };

/**
 * The refresh's summary as history holds it: counts, with OpenRouter's failure
 * reduced to its kind. The sample of added model keys stays in the log.
 */
type ModelCatalogRefreshReport = Omit<ModelCatalogRefreshed, "openRouter" | "added"> & {
  openRouter:
    | Exclude<OpenRouterOutcome, { kind: "failed" }>
    | { kind: "failed"; error: RefreshFailure; carried: number };
};

export interface ModelCatalogActivities {
  refreshModelCatalog(): Promise<ActivityOutcome<ModelCatalogRefreshReport, never>>;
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
): Promise<Result<ModelCatalogRefreshReport, RefreshFailure>> {
  const result = await deps.refresh();
  if (result.isErr()) {
    deps.log.warn({ error: result.error }, "model catalog refresh failed");
    return err({ kind: result.error.kind });
  }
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
  return ok(report(refreshed));
}

function report({
  added: _sample,
  ...refreshed
}: ModelCatalogRefreshed): ModelCatalogRefreshReport {
  return {
    ...refreshed,
    openRouter: match(refreshed.openRouter)
      .with({ kind: "failed" }, ({ error, carried }) => ({
        kind: "failed" as const,
        error: { kind: error.kind },
        carried,
      }))
      .with({ kind: "off" }, { kind: "refreshed" }, (outcome) => outcome)
      .exhaustive(),
  };
}
