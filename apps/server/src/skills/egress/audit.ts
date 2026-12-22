import type { EgressSubject } from "./credential.js";
import type { EgressTarget } from "./policy.js";
import type { EgressRefusalReason } from "./reasons.js";

/** How a request whose row was `pending` ended. */
export type EgressCompletion = {
  responseBytes: number;
  /** The upstream's; null when no response of its began. */
  status: number | null;
} & (
  | { kind: "forwarded" }
  /** The tunnel refused the address, so nothing was sent. */
  | { kind: "denied"; reason: "blocked_address" }
  | { kind: "failed"; reason: "too_large" | "timeout" | "upstream_error" | "client_aborted" }
);

/**
 * The record of what the proxy did (design/skills.md → Egress proxy → Audit).
 * `begin` commits before anything is forwarded, and a failure to write it
 * refuses the request.
 */
export interface EgressAudit {
  /** Inserts the `pending` row of a request about to be forwarded, and returns its id. */
  begin(args: {
    subject: EgressSubject;
    target: EgressTarget;
    requestBytes: number;
  }): Promise<string>;
  complete(rowId: string, completion: EgressCompletion): Promise<void>;
  refused(args: {
    subject: EgressSubject;
    target: EgressTarget;
    reason: Exclude<EgressRefusalReason, "credential_missing">;
  }): Promise<void>;
  shadowed(args: { subject: EgressSubject; target: EgressTarget }): Promise<void>;
}
