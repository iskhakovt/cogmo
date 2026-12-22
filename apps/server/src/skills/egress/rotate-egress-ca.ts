import { err, type Result } from "neverthrow";
import { type EgressCaDeps, mintEgressCa } from "./ca.js";

/** Why a rotation was refused. */
export type RotateEgressCaError =
  /** The proxy has not run yet, so there is nothing to rotate. */
  | { kind: "no_ca" }
  /** No proxy holder has started since the last rotation. */
  | { kind: "rotation_pending" };

/** Mints the next generation, which the next proxy holder takes up. */
export async function rotateEgressCa(
  deps: EgressCaDeps,
): Promise<Result<{ generation: number }, RotateEgressCaError>> {
  return deps.bootstrapLock(async () => {
    const active = await deps.runInTx((tx) => deps.store.getActiveCa(tx));
    if (active === null) return err({ kind: "no_ca" });
    return (await mintEgressCa(deps)).map(({ generation }) => ({ generation }));
  });
}
