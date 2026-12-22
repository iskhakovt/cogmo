import { err, ok, type Result } from "neverthrow";
import type { EgressUnavailable } from "./egress-unavailable.js";
import type { RegisterEgressDeps } from "./register-egress-down.js";

/**
 * `register_install` → `register_code`: from here the install credential is
 * refused, so the skill's code may run. Errs for a session no longer
 * at `register_install`.
 */
export async function startRegisterCode(
  deps: Pick<RegisterEgressDeps, "runInTx" | "store">,
  registerSessionId: string,
): Promise<Result<void, EgressUnavailable>> {
  const moved = await deps.runInTx((tx) => deps.store.startRegisterCode(tx, registerSessionId));
  return moved ? ok() : err({ kind: "install_phase_over" });
}
