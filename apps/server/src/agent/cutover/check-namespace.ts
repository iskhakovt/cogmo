import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { CutoverStore } from "../store/index.js";
import { handoverStanding } from "./handover-standing.js";

/** This database's work was handed to `handedTo`, and the process is connected to `connectedTo`: namespace ids. */
export interface OtherNamespace {
  kind: "other_namespace";
  handedTo: string;
  connectedTo: string;
}

export interface CheckNamespaceDeps {
  runInTx: Transactor;
  store: Pick<CutoverStore, "findCurrentCutover">;
}

/**
 * Whether work may start in the namespace `namespaceId`: this database's work
 * was handed to it, or to none yet. Reads alone, so a refusal leaves the
 * handover as it was.
 */
export async function checkNamespace(
  { runInTx, store }: CheckNamespaceDeps,
  namespaceId: string,
): Promise<Result<void, OtherNamespace>> {
  const current = await runInTx((tx) => store.findCurrentCutover(tx));
  return match(handoverStanding(current, namespaceId))
    .returnType<Result<void, OtherNamespace>>()
    .with({ at: "none" }, { at: "rearming" }, { at: "done" }, () => ok(undefined))
    .with({ at: "elsewhere" }, ({ cutover }) =>
      err({
        kind: "other_namespace",
        handedTo: cutover.namespaceId,
        connectedTo: namespaceId,
      }),
    )
    .exhaustive();
}

/** The operator's account of the refusal: both ids, and its two causes. */
export function describeOtherNamespace({ handedTo, connectedTo }: OtherNamespace): string {
  return (
    `This database's work was handed to the Temporal namespace with id ${handedTo}, and the ` +
    `one connected to has id ${connectedTo}. Either TEMPORAL_ADDRESS or TEMPORAL_NAMESPACE is ` +
    "wrong: correct it. Or Temporal was created again: run `cogmo temporal rebuild`, then start " +
    "`serve` (deploy.md → Losing Temporal's databases)."
  );
}
