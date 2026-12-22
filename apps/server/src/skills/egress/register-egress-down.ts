import { err, ok, type Result } from "neverthrow";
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
  /** The live listener's record, one per process that serves the proxy; null when none is live. */
  listenerId(): Promise<string | null>;
}

/** What a register's credential speaks for. */
export type RegisterEgressSubject = Extract<EgressSubject, { registerSessionId: string }>;

/** The proxy as a register finds it. */
export interface ServingProxy {
  caGeneration: number;
  listenerId: string;
}

/**
 * The proxy that could serve a register now, or why none could. Its CA and
 * listener are read on both sides of its answer, so the answer is theirs.
 */
export async function servingProxy(
  deps: Pick<RegisterEgressDeps, "containers" | "listenerId">,
): Promise<Result<ServingProxy, EgressUnavailable>> {
  const caGeneration = await deps.containers.activeCaGeneration();
  if (caGeneration === null) return err({ kind: "no_active_ca" });
  const listenerId = await deps.listenerId();
  if (listenerId === null) return err({ kind: "no_listener" });
  if (!(await deps.containers.healthy())) return err({ kind: "no_answer" });
  if ((await deps.listenerId()) !== listenerId) return err({ kind: "proxy_replaced" });
  if ((await deps.containers.activeCaGeneration()) !== caGeneration) {
    return err({ kind: "ca_rotated" });
  }
  return ok({ caGeneration, listenerId });
}

/**
 * Why the proxy may not have served a register since it began, or null when
 * it is up as it was, with the same CA and process, and still admits
 * `subject`'s credential.
 */
export async function registerEgressDown(
  deps: RegisterEgressDeps,
  began: ServingProxy,
  subject: RegisterEgressSubject,
): Promise<EgressUnavailable | null> {
  const now = await servingProxy(deps);
  if (now.isErr()) return now.error;
  if (now.value.caGeneration !== began.caGeneration) return { kind: "ca_rotated" };
  if (now.value.listenerId !== began.listenerId) return { kind: "proxy_replaced" };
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
    .with({ kind: "missing" }, { kind: "not_admitted" }, () => ({ kind: "credential_refused" }))
    .exhaustive();
}
