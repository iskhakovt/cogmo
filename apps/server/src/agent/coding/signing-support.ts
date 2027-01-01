/**
 * Whether a session's container can sign with the repo's key, asked before
 * the CLI starts: a key type newer than the image's OpenSSH would otherwise
 * fail at the publish, after the work is done.
 */

import { err, ok, type Result } from "neverthrow";
import type { SandboxSession } from "../../sandbox/index.js";
import { MLDSA44_ED25519 } from "../../secrets/ssh-keygen.js";
import type { Aborted } from "./aborted.js";
import { GIT_IDLE_MS, GIT_LOCAL_TOTAL_MS, runSignalled } from "./container-git.js";
import { loadRepoIdentity, type RepoIdentityDeps } from "./repo-identity.js";
import type { CodingRepoRow } from "./store/index.js";
import type { TaskFailure } from "./types.js";

const CANNOT_SIGN: TaskFailure = {
  reason: "credentials_unavailable",
  detail:
    `the task's image cannot sign commits with the GitHub identity's ${MLDSA44_ED25519} key: that takes OpenSSH 10.6 or later. ` +
    "Update OpenSSH in the image, or run `cogmo setup` and replace the signing key with one of another type.",
};

/**
 * Only the hybrid is asked about: any OpenSSH that signs commits at all takes
 * the other types. `ssh-keygen` reads the public key alone, so no
 * credential enters a container that runs the task's code. A missing identity
 * is left to verify's credentials gate.
 */
export async function checkSigningSupport(
  deps: RepoIdentityDeps,
  repo: Pick<CodingRepoRow, "identityName">,
  container: Pick<SandboxSession, "execStreaming">,
  signal: AbortSignal,
): Promise<Result<void, { kind: "errored"; failure: TaskFailure } | Aborted>> {
  const identity = await loadRepoIdentity(deps, repo);
  if (identity.isErr() || !identity.value.sshPublicKey.startsWith(`${MLDSA44_ED25519} `)) {
    return ok(undefined);
  }
  const read = await runSignalled(
    container,
    [
      "sh",
      "-c",
      `printf '%s\\n' "$1" | ssh-keygen -l -f /dev/stdin`,
      "sh",
      identity.value.sshPublicKey.trim(),
    ],
    { workingDir: "/", env: {}, timeoutMs: GIT_LOCAL_TOTAL_MS, idleTimeoutMs: GIT_IDLE_MS },
    signal,
  );
  return read.andThen(({ exitCode }) =>
    exitCode === 0 ? ok(undefined) : err({ kind: "errored" as const, failure: CANNOT_SIGN }),
  );
}
