import { match } from "ts-pattern";
import type { CaBundleError } from "./ca-bundle.js";

/** Why the egress proxy cannot serve a session, or a register's checks. */
export type EgressUnavailable =
  | CaBundleError
  | { kind: "no_answer" }
  /** Its socket may answer, but no process is recorded as serving it. */
  | { kind: "no_listener" }
  /** The active CA is not the one the register, or a check of the proxy, began under. */
  | { kind: "ca_rotated" }
  /** Another process's proxy serves than when the register, or a check of the proxy, began. */
  | { kind: "proxy_replaced" }
  /** The register's row no longer admits the credential of its phase. */
  | { kind: "credential_refused" }
  /** The register's row had left `register_install` before its code phase could start. */
  | { kind: "install_phase_over" };

export function describeEgressUnavailable(error: EgressUnavailable): string {
  return match(error)
    .with(
      { kind: "no_active_ca" },
      () => "the egress proxy has no CA yet: cogmo serve mints it when it starts one",
    )
    .with({ kind: "no_answer" }, () => "the egress proxy does not answer")
    .with({ kind: "no_listener" }, () => "no cogmo serve has the egress proxy listening")
    .with({ kind: "ca_rotated" }, () => "the egress proxy's CA was replaced during the checks")
    .with({ kind: "proxy_replaced" }, () => "the egress proxy was replaced during the checks")
    .with({ kind: "credential_refused" }, () => "the register's egress credential ran out")
    .with({ kind: "install_phase_over" }, () => "the register's egress session had already ended")
    .exhaustive();
}
