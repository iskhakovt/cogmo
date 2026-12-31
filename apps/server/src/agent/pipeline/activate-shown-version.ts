import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { activationRequest, type PipelineActivationTap } from "./activation-request.js";
import type { PipelineStore } from "./store/index.js";

const log = logger.child({ component: "pipeline.activate" });

export type ActivateShownVersionError =
  | { kind: "not_found" }
  /** Another version was defined since the preview, or it would read differently now. */
  | { kind: "outdated_preview"; name: string };

/**
 * Activate the definition version whose preview the owner accepted, the only
 * way one becomes active. Accepting it again changes nothing.
 */
export async function activateShownVersion(
  deps: {
    runInTx: Transactor;
    store: Pick<PipelineStore, "getDefinition" | "getDefinitionByName" | "activateDefinition">;
  },
  { userId, definitionId, token }: PipelineActivationTap & { userId: string },
): Promise<Result<{ name: string; version: number }, ActivateShownVersionError>> {
  const activated = await deps.runInTx(
    async (tx): Promise<Result<{ name: string; version: number }, ActivateShownVersionError>> => {
      const row = await deps.store.getDefinition(tx, definitionId);
      if (row?.userId !== userId) return err({ kind: "not_found" });
      const latest = await deps.store.getDefinitionByName(tx, userId, row.name);
      if (latest === undefined) return err({ kind: "not_found" });
      if (activationRequest(row, latest.version).token !== token) {
        return err({ kind: "outdated_preview", name: row.name });
      }
      const outcome = await deps.store.activateDefinition(tx, userId, row.id);
      if (outcome.kind === "not_found") return err({ kind: "not_found" });
      return ok({ name: outcome.name, version: outcome.version });
    },
  );
  if (activated.isOk()) {
    log.info({ definitionId, version: activated.value.version, userId }, "pipeline activated");
  }
  return activated;
}
