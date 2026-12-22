import { err, ok, type Result } from "neverthrow";
import type { EgressGrant } from "../egress/container-egress.js";
import type { EgressUnavailable } from "../egress/egress-unavailable.js";
import { endRegisterSession } from "../egress/end-register-session.js";
import {
  type RegisterEgressDeps,
  type RegisterEgressSubject,
  registerEgressDown,
} from "../egress/register-egress-down.js";
import { startRegisterCode } from "../egress/start-register-code.js";
import { startRegisterSession } from "../egress/start-register-session.js";

/** One exec's way out of a session; undefined where the deployment has no egress proxy. */
export type RegisterGrant = EgressGrant | undefined;

/** The credentials of one register, each admitted in its own phase. */
export interface RegisterEgress {
  /** The lockfile compile's and the install's. */
  installGrant: RegisterGrant;
  /**
   * Refuses the install's from here on, and resolves to the one of the
   * sessions that run the skill's code. Errs with why it could not.
   */
  startCode(): Promise<Result<RegisterGrant, EgressUnavailable>>;
}

/**
 * Run `checks`, a register's or an approve's sessions, with their egress
 * credentials, revoked once it settles (design/skills.md → Egress proxy →
 * Draftless register phases). A proxy that cannot serve them errs with
 * `unavailable` of why, before the checks and in place of their own error: a
 * refusal it caused is no verdict on the tip.
 */
export async function withRegisterEgress<T, E>(
  deps: RegisterEgressDeps | undefined,
  tip: { skillName: string; tipSha: string },
  unavailable: (why: EgressUnavailable) => E,
  checks: (egress: RegisterEgress) => Promise<Result<T, E>>,
): Promise<Result<T, E>> {
  if (deps === undefined) {
    return checks({ installGrant: undefined, startCode: async () => ok(undefined) });
  }
  const started = await startRegisterSession(deps, tip);
  if (started.isErr()) return err(unavailable(started.error));
  const { registerSessionId, began } = started.value;
  let subject: RegisterEgressSubject = { class: "verify_install", registerSessionId };
  try {
    const checked = await checks({
      installGrant: deps.containers.grant(subject),
      startCode: async () => {
        const moved = await startRegisterCode(deps, registerSessionId);
        return moved.map(() => {
          subject = { class: "verify_code", registerSessionId };
          return deps.containers.grant(subject);
        });
      },
    });
    if (checked.isOk()) return checked;
    const down = await registerEgressDown(deps, began, subject);
    return down === null ? checked : err(unavailable(down));
  } finally {
    await endRegisterSession(deps, registerSessionId);
  }
}
