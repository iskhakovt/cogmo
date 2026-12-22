import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { EgressEnd, EgressRequestRow, SkillEgressStore } from "../store/egress.js";
import type { EgressAudit, EgressCompletion } from "./audit.js";
import { type EgressSubject, egressMask, mintEgressCredential } from "./credential.js";
import type { IssuedSecrets } from "./issued-secrets.js";
import type { EgressTarget } from "./policy.js";
import { shadowReply } from "./reasons.js";

export interface EgressAuditDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "beginEgress" | "completeEgress" | "insertEndedEgress">;
  issued: Pick<IssuedSecrets, "redact">;
  credentialKey: Uint8Array;
}

/**
 * The audit as `skill_egress` rows. A container-tier skill chooses the target of
 * its own requests and holds its run's credential, which the row then has
 * masked. A method is one HTTP names.
 */
export function createEgressAudit({
  runInTx,
  store,
  issued,
  credentialKey,
}: EgressAuditDeps): EgressAudit {
  const maskOf = (subject: EgressSubject) =>
    egressMask(mintEgressCredential(credentialKey, subject));
  const rowOf = (
    subject: EgressSubject,
    target: EgressTarget,
    requestBytes: number,
  ): EgressRequestRow => {
    const mask = maskOf(subject);
    return {
      runId: subject.runId,
      credentialClass: subject.class,
      method: target.method,
      origin: mask.text(target.origin),
      path: issued.redact(subject.runId, mask.text(target.path)),
      requestBytes,
    };
  };
  // Each row is built before its transaction, which may start after the run ended.
  return {
    begin: ({ subject, target, requestBytes }) => {
      const row = rowOf(subject, target, requestBytes);
      return runInTx((tx) => store.beginEgress(tx, row));
    },
    complete: async (rowId, completion) => {
      await runInTx((tx) => store.completeEgress(tx, rowId, endOf(completion)));
    },
    refused: ({ subject, target, reason }) => {
      const row = rowOf(subject, target, 0);
      return runInTx((tx) =>
        store.insertEndedEgress(tx, row, {
          outcome: "denied",
          failureReason: reason,
          status: null,
          responseBytes: 0,
        }),
      );
    },
    shadowed: ({ subject, target }) => {
      const { statusCode, body } = shadowReply();
      const row = rowOf(subject, target, 0);
      return runInTx((tx) =>
        store.insertEndedEgress(tx, row, {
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
