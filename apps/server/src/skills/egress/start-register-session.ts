import { err, ok, type Result } from "neverthrow";
import type { EgressUnavailable } from "./egress-unavailable.js";
import { type RegisterEgressDeps, registerEgressDown } from "./register-egress-down.js";

/**
 * Open a register's session, at `register_install`, for the tip whose checks
 * are about to start one (design/skills.md → Egress proxy → Draftless register
 * phases). Errs with why the proxy could not serve it, writing nothing.
 */
export async function startRegisterSession(
  deps: RegisterEgressDeps,
  tip: { skillName: string; tipSha: string },
): Promise<Result<string, EgressUnavailable>> {
  const down = await registerEgressDown(deps);
  if (down !== null) return err(down);
  return ok(await deps.runInTx((tx) => deps.store.insertRegisterSession(tx, tip)));
}
