import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { EgressEnd, EgressRequestRow, SkillEgressStore } from "../store/egress.js";
import type { EgressAudit, EgressCompletion } from "./audit.js";
import type { EgressSubject } from "./credential.js";
import type { IssuedSecrets } from "./issued-secrets.js";
import type { EgressTarget } from "./policy.js";
import { shadowReply } from "./reasons.js";

export interface EgressAuditDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "beginEgress" | "completeEgress" | "insertEndedEgress">;
  issued: Pick<IssuedSecrets, "redact">;
}

/** The audit as `skill_egress` rows. */
export function createEgressAudit({ runInTx, store, issued }: EgressAuditDeps): EgressAudit {
  const rowOf = (
    { class: credentialClass, runId }: EgressSubject,
    target: EgressTarget,
    requestBytes: number,
  ): EgressRequestRow => ({
    runId,
    credentialClass,
    method: target.method,
    origin: target.origin,
    path: issued.redact(runId, target.path),
    requestBytes,
  });
  return {
    begin: ({ subject, target, requestBytes }) =>
      runInTx((tx) => store.beginEgress(tx, rowOf(subject, target, requestBytes))),
    complete: async (rowId, completion) => {
      await runInTx((tx) => store.completeEgress(tx, rowId, endOf(completion)));
    },
    refused: ({ subject, target, reason }) =>
      runInTx((tx) =>
        store.insertEndedEgress(tx, rowOf(subject, target, 0), {
          outcome: "denied",
          failureReason: reason,
          status: null,
          responseBytes: 0,
        }),
      ),
    shadowed: ({ subject, target }) => {
      const { statusCode, body } = shadowReply();
      return runInTx((tx) =>
        store.insertEndedEgress(tx, rowOf(subject, target, 0), {
          outcome: "shadowed",
          status: statusCode,
          responseBytes: Buffer.byteLength(body),
        }),
      );
    },
  };
}

function endOf(completion: EgressCompletion): EgressEnd {
  const { responseBytes } = completion;
  return match(completion)
    .returnType<EgressEnd>()
    .with({ kind: "forwarded" }, ({ status }) => ({
      outcome: "forwarded",
      status,
      responseBytes,
    }))
    .with({ kind: "denied" }, { kind: "failed" }, ({ kind, reason, status }) => ({
      outcome: kind,
      failureReason: reason,
      status,
      responseBytes,
    }))
    .exhaustive();
}
