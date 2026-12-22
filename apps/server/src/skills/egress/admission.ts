import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import type { EgressSubject } from "./credential.js";
import type { EgressAdmission } from "./policy.js";

export interface EgressAdmissionDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "getEgressRun">;
  /** `network.allow` of skill `name` as committed at `gitSha`. */
  loadAllow(name: string, gitSha: string): Promise<ReadonlyArray<string>>;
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
  const run = await deps.runInTx((tx) => deps.store.getEgressRun(tx, subject.runId));
  return match(run)
    .returnType<Promise<EgressAdmission>>()
    .with({ kind: "missing" }, async () => ({ kind: "missing" }))
    .with({ kind: "not_in_flight" }, async () => ({ kind: "revoked", subject }))
    .with({ kind: "in_flight" }, async ({ skillName, gitSha, shadow }) => ({
      kind: "admitted",
      subject,
      allow: await deps.loadAllow(skillName, gitSha),
      shadow,
    }))
    .exhaustive();
}
