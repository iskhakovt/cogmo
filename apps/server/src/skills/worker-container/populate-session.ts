import type { Result } from "neverthrow";
import {
  DEFAULT_DEPENDENCY_SESSION_LIMITS,
  ensureVenvPopulated,
  INSTALL_TIMEOUT_MS,
  type LockfileSnapshot,
  type VenvPopulateError,
} from "../deps.js";
import type { EgressGrant } from "../egress/container-egress.js";
import { type SkillsSessionHost, withOneShotSession } from "./one-shot-session.js";

/**
 * Populate `lockfile`'s venv in a session of its own, which runs the populate
 * script and no skill code, and is the one skills session that writes the venv
 * volume (design/skills-runtime.md → Populate → Populate session). It is deleted
 * before this returns.
 */
export function populateInOwnSession(
  host: SkillsSessionHost,
  params: {
    lockfile: LockfileSnapshot;
    venvsVolume: string;
    /** The install's way out: the run's `populate` credential, or register's `verify_install`. */
    grant: EgressGrant | undefined;
    signal: AbortSignal | undefined;
  },
): Promise<Result<void, VenvPopulateError>> {
  const { lockfile, venvsVolume, grant, signal } = params;
  return withOneShotSession<void, VenvPopulateError>(
    host,
    {
      name: "install",
      kind: "populate",
      venvsVolume,
      resourceLimits: DEFAULT_DEPENDENCY_SESSION_LIMITS,
      budgetMs: INSTALL_TIMEOUT_MS,
    },
    signal,
    (message) => ({ kind: "transport_failed", message }),
    (session, { taskId, signal: running }) =>
      ensureVenvPopulated({
        session,
        lockfileHash: lockfile.hash,
        lockfileContents: lockfile.contents,
        sessionId: taskId,
        ...(grant && { egress: grant }),
        ...(running && { signal: running }),
      }),
  );
}
