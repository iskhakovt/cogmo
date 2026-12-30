import type { EgressSubject } from "./credential.js";
import type { EgressTarget } from "./policy.js";
import type { RecordedRefusalReason } from "./reasons.js";
import type { EgressBindings } from "./secret-placement.js";

/** How a request whose row was `pending` ended; `status` is the upstream's. */
export type EgressCompletion = { responseBytes: number } & (
  | { kind: "forwarded"; status: number }
  /** The tunnel refused the address, so nothing was sent. */
  | { kind: "denied"; reason: "blocked_address"; status: null }
  | {
      kind: "failed";
      reason: "too_large" | "timeout" | "upstream_error" | "client_aborted";
      /** Null when no response of its began. */
      status: number | null;
    }
);

/**
 * The record of what the proxy did (design/skills-egress.md → Egress proxy → Audit).
 * `begin` commits before anything is forwarded, and a failure to write it
 * refuses the request.
 */
export interface EgressAudit {
  /** Inserts the `pending` row of a request about to be forwarded, and returns its id. */
  begin(args: {
    subject: EgressSubject;
    target: EgressTarget;
    requestBytes: number;
    bindings: EgressBindings;
  }): Promise<string>;
  complete(rowId: string, completion: EgressCompletion): Promise<void>;
  refused(args: {
    subject: EgressSubject;
    target: EgressTarget;
    reason: RecordedRefusalReason;
    bindings: EgressBindings;
  }): Promise<void>;
  shadowed(args: {
    subject: EgressSubject;
    target: EgressTarget;
    bindings: EgressBindings;
  }): Promise<void>;
}
