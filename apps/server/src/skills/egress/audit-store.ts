import { match, P } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { EgressEnd, EgressRequestRow, SkillEgressStore } from "../store/egress.js";
import type { EgressAudit, EgressCompletion } from "./audit.js";
import {
  type EgressSubject,
  egressMask,
  mintEgressCredential,
  REGISTER_EGRESS_CLASSES,
  RUN_EGRESS_CLASSES,
} from "./credential.js";
import type { IssuedSecrets } from "./issued-secrets.js";
import type { EgressTarget } from "./policy.js";
import { shadowReply } from "./reasons.js";
import type { EgressBindings } from "./secret-placement.js";

export interface EgressAuditDeps {
  runInTx: Transactor;
  store: Pick<SkillEgressStore, "beginEgress" | "completeEgress" | "insertEndedEgress">;
  issued: Pick<IssuedSecrets, "redact">;
  credentialKey: Uint8Array;
}

/**
 * The audit as `skill_egress` rows. A container-tier skill chooses the target of
 * its own requests and holds its session's credential, which the row then has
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
    { method, origin, path }: EgressTarget,
    requestBytes: number,
    named: EgressBindings,
  ): EgressRequestRow => {
    const mask = maskOf(subject);
    const masked = mask.text(origin);
    const bindings = named.length === 0 ? null : named;
    return (
      match(subject)
        .returnType<EgressRequestRow>()
        .with({ class: P.union(...RUN_EGRESS_CLASSES) }, ({ class: credentialClass, runId }) => ({
          credentialClass,
          runId,
          method,
          // A refused CONNECT's is the skill's own text, any other a URL's
          // origin. A run open elsewhere redacts to nothing, which would hide
          // the refused host.
          origin: method === "CONNECT" ? issued.redact(runId, masked) || masked : masked,
          path: issued.redact(runId, mask.text(path)),
          requestBytes,
          bindings,
        }))
        // A register issues no secret to its sessions but their credential.
        .with(
          { class: P.union(...REGISTER_EGRESS_CLASSES) },
          ({ class: credentialClass, registerSessionId }) => ({
            credentialClass,
            registerSessionId,
            method,
            origin: masked,
            path: mask.text(path),
            requestBytes,
            bindings,
          }),
        )
        .exhaustive()
    );
  };
  // Each row is built before its transaction, which may start after the run ended.
  return {
    begin: ({ subject, target, requestBytes, bindings }) => {
      const row = rowOf(subject, target, requestBytes, bindings);
      return runInTx((tx) => store.beginEgress(tx, row));
    },
    complete: async (rowId, completion) => {
      await runInTx((tx) => store.completeEgress(tx, rowId, endOf(completion)));
    },
    refused: ({ subject, target, reason, bindings }) => {
      const row = rowOf(subject, target, 0, bindings);
      return runInTx((tx) =>
        store.insertEndedEgress(tx, row, {
          outcome: "denied",
          failureReason: reason,
          status: null,
          responseBytes: 0,
        }),
      );
    },
    shadowed: ({ subject, target, bindings }) => {
      const { statusCode, body } = shadowReply();
      const row = rowOf(subject, target, 0, bindings);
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
