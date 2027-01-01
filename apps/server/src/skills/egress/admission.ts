import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { SkillStore } from "../store/index.js";
import type { SkillManifest } from "../types.js";
import {
  type EgressSubject,
  REGISTER_EGRESS_CLASSES,
  REGISTER_PHASE_OF,
  RUN_EGRESS_CLASSES,
} from "./credential.js";
import type { SkillEgressPolicy } from "./load-skill-egress.js";
import type { EgressLimitsKey } from "./pin-tunnel.js";
import type { EgressAdmission } from "./policy.js";

/**
 * Where an install's credential may go: the hosts of uv's default index, since
 * no dependency exec reads other configuration (`DEPENDENCY_EXEC_OPTIONS`).
 */
const PACKAGE_INDEX_HOSTS: ReadonlyArray<string> = ["pypi.org:443", "files.pythonhosted.org:443"];

const RUN_LIMITS: Readonly<Record<SkillManifest["tier"], EgressLimitsKey>> = {
  wasm: "run",
  container: "container_run",
};

export interface EgressAdmissionDeps {
  runInTx: Transactor;
  runs: Pick<SkillStore, "getEgressRun">;
  registerSessions: Pick<SkillEgressStore, "getEgressRegisterSession">;
  /** The egress policy of skill `name` as committed at `gitSha`. */
  loadPolicy(name: string, gitSha: string): Promise<SkillEgressPolicy>;
}

/**
 * Where a verified credential's subject stands, read from its run or its
 * register's session on each request, so one that ends is refused from its next
 * one, whichever process ended it (design/skills-egress.md → Egress proxy → Per-run
 * identity).
 */
export function admitEgress(
  deps: EgressAdmissionDeps,
  subject: EgressSubject,
): Promise<EgressAdmission> {
  return match(subject)
    .with({ class: P.union(...RUN_EGRESS_CLASSES) }, (run) => admitRun(deps, run))
    .with({ class: P.union(...REGISTER_EGRESS_CLASSES) }, (register) =>
      admitRegister(deps, register),
    )
    .exhaustive();
}

/** An install, forwarded to the package index alone. It is no act of a skill's, so it is never shadowed. */
function admittedInstall(subject: EgressSubject): EgressAdmission {
  return {
    kind: "admitted",
    subject,
    allow: PACKAGE_INDEX_HOSTS,
    limits: "populate",
    shadow: false,
    bound: [],
  };
}

async function admitRegister(
  deps: EgressAdmissionDeps,
  subject: Extract<EgressSubject, { registerSessionId: string }>,
): Promise<EgressAdmission> {
  const { registerSessionId } = subject;
  const phase = REGISTER_PHASE_OF[subject.class];
  const session = await deps.runInTx((tx) =>
    deps.registerSessions.getEgressRegisterSession(tx, { phase, registerSessionId }),
  );
  return match(session)
    .returnType<Promise<EgressAdmission>>()
    .with({ kind: "missing" }, async () => ({ kind: "missing" }))
    .with({ kind: "not_admitted" }, async () => ({ kind: "revoked", subject }))
    .with({ kind: "admitted" }, ({ skillName, tipSha }) =>
      match(subject.class)
        .returnType<Promise<EgressAdmission>>()
        .with("verify_install", async () => admittedInstall(subject))
        .with("verify_code", async () => {
          const { allow } = await deps.loadPolicy(skillName, tipSha);
          return { kind: "shadow_only", subject, allow };
        })
        .exhaustive(),
    )
    .exhaustive();
}

async function admitRun(
  deps: EgressAdmissionDeps,
  subject: Extract<EgressSubject, { runId: string }>,
): Promise<EgressAdmission> {
  const run = await deps.runInTx((tx) => deps.runs.getEgressRun(tx, subject));
  return match(run)
    .returnType<Promise<EgressAdmission>>()
    .with({ kind: "missing" }, async () => ({ kind: "missing" }))
    .with({ kind: "not_admitted" }, async () => ({ kind: "revoked", subject }))
    .with({ kind: "admitted" }, ({ skillName, gitSha, shadow }) =>
      match(subject.class)
        .returnType<Promise<EgressAdmission>>()
        .with("run", async () => {
          const { allow, tier, bound } = await deps.loadPolicy(skillName, gitSha);
          return { kind: "admitted", subject, allow, limits: RUN_LIMITS[tier], shadow, bound };
        })
        .with("populate", async () => admittedInstall(subject))
        .exhaustive(),
    )
    .exhaustive();
}
