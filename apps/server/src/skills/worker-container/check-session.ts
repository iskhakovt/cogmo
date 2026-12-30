import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { SandboxSession } from "../../sandbox/index.js";
import type { CpythonCheckError, CpythonCheckOutcome, CpythonChecks } from "../cpython-checks.js";
import {
  DEFAULT_DEPENDENCY_SESSION_LIMITS,
  isLockfileContentRefusal,
  type VenvPopulateError,
} from "../deps.js";
import { CheckReplySchema, type CheckRequest, RUNTIME_PYTHON } from "../protocol.js";
import { execForReply, type SkillsSessionHost, withOneShotSession } from "./one-shot-session.js";
import { populateInOwnSession } from "./populate-session.js";

/** The tools' budget in a check session. */
const CHECK_TIMEOUT_MS = 120_000;

export interface SandboxCpythonChecksOptions extends SkillsSessionHost {
  /**
   * The shared venv volume, which carries the populate session's venv to the
   * check session; without it, a lockfile's checks are unavailable.
   */
  depsCacheVolumeName: string | undefined;
}

/**
 * Register's {@link CpythonChecks} over sessions of the skills image
 * (design/skills-deploy.md → Register-time CPython checks → Which session). With
 * dependencies, a populate session installs the lockfile's venv on the shared
 * volume first, and the check session mounts it read-only. The check session
 * has no network. Behind the egress proxy no session has one: each has its
 * egress socket, and the install alone a credential (design/skills-egress.md →
 * Egress proxy). Each session is deleted whatever the outcome, and none
 * outlives the register's signal. Every session's bounds are Cogmo's, never
 * the skill's.
 */
export function makeSandboxCpythonChecks(opts: SandboxCpythonChecksOptions): CpythonChecks {
  return {
    async check({ body, testBody, dependencies, lockfile, grant, signal }) {
      const venvsVolume = opts.depsCacheVolumeName;
      if (lockfile !== null) {
        if (venvsVolume === undefined) {
          return err(unavailable("a skill's dependencies need the shared venv volume"));
        }
        const installed = await populateInOwnSession(opts, {
          lockfile,
          venvsVolume,
          grant,
          signal,
        });
        if (installed.isErr()) return err(installFailure(installed.error));
      }
      const request: CheckRequest = {
        body,
        testBody,
        dependencies: [...dependencies],
        lockfileHash: lockfile?.hash ?? null,
      };
      return withOneShotSession(
        opts,
        {
          name: "check",
          kind: "skill_code",
          venvsVolume: lockfile === null ? undefined : venvsVolume,
          resourceLimits: DEFAULT_DEPENDENCY_SESSION_LIMITS,
          budgetMs: CHECK_TIMEOUT_MS,
        },
        signal,
        unavailable,
        (session, { signal: running }) => runChecks(session, request, running),
      );
    },
  };
}

function unavailable(detail: string): CpythonCheckError {
  return { kind: "unavailable", detail };
}

/**
 * A sync uv refuses for the lockfile's content is a verdict on the lockfile;
 * any other failure may clear on a retry.
 */
function installFailure(error: VenvPopulateError): CpythonCheckError {
  return match(error)
    .returnType<CpythonCheckError>()
    .with({ kind: "populate_failed" }, ({ message }) =>
      isLockfileContentRefusal(message)
        ? { kind: "lockfile_invalid", detail: message }
        : unavailable(`the skill's dependencies did not install: ${message}`),
    )
    .with({ kind: "transport_failed" }, ({ message }) =>
      unavailable(`the install did not finish: ${message}`),
    )
    .exhaustive();
}

/** Run `cogmo_skills_runtime.check` on the request and read its one reply. */
async function runChecks(
  session: SandboxSession,
  request: CheckRequest,
  signal: AbortSignal | undefined,
): Promise<Result<CpythonCheckOutcome, CpythonCheckError>> {
  const reply = await execForReply(session, {
    argv: [RUNTIME_PYTHON, "-I", "-m", "cogmo_skills_runtime.check"],
    stdin: JSON.stringify(request),
    schema: CheckReplySchema,
    timeoutMs: CHECK_TIMEOUT_MS,
    signal,
    label: "the check runner",
  });
  if (reply.isErr()) return err(unavailable(reply.error.message));
  return match(reply.value)
    .returnType<Result<CpythonCheckOutcome, CpythonCheckError>>()
    .with({ type: "check_findings" }, ({ findings, suppressions, toolchainVersion, testRunner }) =>
      ok({ findings, suppressions, toolchainVersion, testRunner: testRunner === true }),
    )
    .with({ type: "fatal" }, ({ error }) => err(unavailable(`the checks could not run: ${error}`)))
    .exhaustive();
}
