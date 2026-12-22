import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { SkillManifest } from "../types.js";
import type { EgressSubject } from "./credential.js";
import type { SkillEgressPolicy } from "./load-skill-egress.js";
import type { EgressLimitsKey } from "./pin-tunnel.js";
import type { EgressAdmission } from "./policy.js";

/**
 * Where a `populate` credential may go: the hosts of uv's default index, since
 * the populate reads no other configuration (`DEPENDENCY_EXEC_OPTIONS`).
 */
const PACKAGE_INDEX_HOSTS: ReadonlyArray<string> = ["pypi.org:443", "files.pythonhosted.org:443"];

const RUN_LIMITS: Readonly<Record<SkillManifest["tier"], EgressLimitsKey>> = {
  wasm: "run",
  container: "container_run",
};

export interface EgressAdmissionDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "getEgressRun">;
  /** The egress policy of skill `name` as committed at `gitSha`. */
  loadPolicy(name: string, gitSha: string): Promise<SkillEgressPolicy>;
}

/**
 * Where a verified credential's subject stands, read from its run on each
 * request, so a run that ends is refused from its next one, whichever
 * process ended it (design/skills.md → Egress proxy → Per-run identity).
 */
export async function admitEgress(
  deps: EgressAdmissionDeps,
  subject: EgressSubject,
): Promise<EgressAdmission> {
  const run = await deps.runInTx((tx) => deps.store.getEgressRun(tx, subject));
  return match(run)
    .returnType<Promise<EgressAdmission>>()
    .with({ kind: "missing" }, async () => ({ kind: "missing" }))
    .with({ kind: "not_admitted" }, async () => ({ kind: "revoked", subject }))
    .with({ kind: "admitted" }, ({ skillName, gitSha, shadow }) =>
      match(subject.class)
        .returnType<Promise<EgressAdmission>>()
        .with("run", async () => {
          const { allow, tier } = await deps.loadPolicy(skillName, gitSha);
          return { kind: "admitted", subject, allow, limits: RUN_LIMITS[tier], shadow };
        })
        // An install is no act of the skill's, so a shadow run's happens too.
        .with("populate", async () => ({
          kind: "admitted",
          subject,
          allow: PACKAGE_INDEX_HOSTS,
          limits: "populate",
          shadow: false,
        }))
        .exhaustive(),
    )
    .exhaustive();
}
