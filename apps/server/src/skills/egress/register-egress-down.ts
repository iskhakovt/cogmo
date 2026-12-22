import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { ContainerEgress } from "./container-egress.js";
import { type EgressSubject, REGISTER_PHASE_OF } from "./credential.js";
import type { EgressUnavailable } from "./egress-unavailable.js";

/** What a register's sessions need of the egress proxy. */
export interface RegisterEgressDeps {
  runInTx: Transactor;
  store: Pick<
    SkillEgressStore,
    | "insertRegisterSession"
    | "startRegisterCode"
    | "endRegisterSession"
    | "getEgressRegisterSession"
  >;
  containers: Pick<ContainerEgress, "activeCaGeneration" | "healthy" | "grant">;
}

/** What a register's credential speaks for. */
export type RegisterEgressSubject = Extract<EgressSubject, { registerSessionId: string }>;

/**
 * Why the proxy could not serve a register now, or null when it could: with
 * `subject`, whether it still admits that credential as well.
 */
export async function registerEgressDown(
  deps: RegisterEgressDeps,
  subject?: RegisterEgressSubject,
): Promise<EgressUnavailable | null> {
  if ((await deps.containers.activeCaGeneration()) === null) {
    return { kind: "no_active_ca" };
  }
  if (!(await deps.containers.healthy())) return { kind: "no_answer" };
  if (subject === undefined) return null;
  const { registerSessionId } = subject;
  const session = await deps.runInTx((tx) =>
    deps.store.getEgressRegisterSession(tx, {
      phase: REGISTER_PHASE_OF[subject.class],
      registerSessionId,
    }),
  );
  return match(session)
    .returnType<EgressUnavailable | null>()
    .with({ kind: "admitted" }, () => null)
    .with({ kind: "missing" }, { kind: "not_admitted" }, () => ({
      kind: "credential_refused",
    }))
    .exhaustive();
}
