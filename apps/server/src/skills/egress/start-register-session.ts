import type { Result } from "neverthrow";
import type { EgressUnavailable } from "./egress-unavailable.js";
import {
  type RegisterEgressDeps,
  type ServingProxy,
  servingProxy,
} from "./register-egress-down.js";

/** A register's session, and the proxy it began under. */
export interface StartedRegisterSession {
  registerSessionId: string;
  began: ServingProxy;
}

/**
 * Open a register's session, at `register_install`, for the tip whose checks
 * are about to start one (design/skills.md → Egress proxy → Draftless register
 * phases). Errs with why the proxy could not serve it, writing nothing.
 */
export async function startRegisterSession(
  deps: RegisterEgressDeps,
  tip: { skillName: string; tipSha: string },
): Promise<Result<StartedRegisterSession, EgressUnavailable>> {
  return (await servingProxy(deps)).asyncMap(async (began) => ({
    began,
    registerSessionId: await deps.runInTx((tx) => deps.store.insertRegisterSession(tx, tip)),
  }));
}
