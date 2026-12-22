import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { ContainerEgress } from "./container-egress.js";
import { type EgressSubject, REGISTER_PHASE_OF } from "./credential.js";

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
): Promise<string | null> {
  if ((await deps.containers.activeCaGeneration()) === null) {
    return "the egress proxy has no CA yet: cogmo serve mints it when it starts one";
  }
  if (!(await deps.containers.healthy())) return "the egress proxy does not answer";
  if (subject === undefined) return null;
  const { registerSessionId } = subject;
  const session = await deps.runInTx((tx) =>
    deps.store.getEgressRegisterSession(tx, {
      phase: REGISTER_PHASE_OF[subject.class],
      registerSessionId,
    }),
  );
  return match(session)
    .with({ kind: "admitted" }, () => null)
    .with({ kind: "missing" }, { kind: "not_admitted" }, () => {
      return "the register's egress credential ran out";
    })
    .exhaustive();
}
