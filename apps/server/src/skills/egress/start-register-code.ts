import { err, ok, type Result } from "neverthrow";
import type { RegisterEgressDeps } from "./register-egress-down.js";

/**
 * `register_install` → `register_code`: from here the install credential is
 * refused, so the skill's code may run. Errs, for a session no longer at
 * `register_install`, with why.
 */
export async function startRegisterCode(
  deps: Pick<RegisterEgressDeps, "runInTx" | "store">,
  registerSessionId: string,
): Promise<Result<void, string>> {
  const moved = await deps.runInTx((tx) => deps.store.startRegisterCode(tx, registerSessionId));
  return moved ? ok() : err("the register's egress session had already ended");
}
