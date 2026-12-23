import { err, ok, type Result } from "neverthrow";
import {
  type LockfileCompileError,
  type LockfileCompiler,
  type LockfileSnapshot,
  readLockfileAtSha,
} from "../deps.js";
import { checkRuntimePins } from "../runtime-packages.js";
import type { SkillsRepo } from "../skill-files.js";
import type { SkillManifest } from "../types.js";
import type { RegisterGrant } from "./with-register-egress.js";

/**
 * Why the lockfile check refuses a sha: the compile's error kind when the
 * compile failed, else `invalid`, for what the committed file shows.
 * `transport_failed` is the compile not running, which pauses a register;
 * every other kind is terminal for the sha. `message` is as register's
 * `errors[]` carries it.
 */
export interface LockfileCheckError {
  kind: LockfileCompileError["kind"] | "invalid";
  message: string;
}

/**
 * Read the committed `requirements.lock` at a deploy sha and — when a
 * compiler is configured — re-resolve the manifest's dependencies
 * against `uv pip compile` to verify the committed lockfile is
 * current.
 *
 * Returns:
 *   - `ok(null)` — manifest declares no deps; no lockfile is expected
 *     and any committed `requirements.lock` is ignored.
 *   - `ok(snapshot)` — manifest declares deps and a non-empty lockfile is
 *     present. When a compiler is configured, fresh resolver output
 *     byte-matches the committed file. `snapshot.hash` is `sha256(contents)`.
 *   - `err(error)` — manifest declares deps and one of: the
 *     committed lockfile is missing/empty, the resolver couldn't run
 *     ('transport_failed'), the resolver itself failed
 *     ('resolver_failed'), the committed file is stale relative
 *     to a fresh resolve, or it pins pydantic or pydantic-core at
 *     another version than the runtime's, or one of pydantic's other
 *     requirements below its floor ('runtime_package_conflict'). See
 *     {@link LockfileCheckError}.
 *
 * When `verifyFresh` is false, verification degrades to presence + hash
 * only — the committed file is trusted as-is. With `compiler` undefined,
 * `verifyFresh` checks presence, hash and the runtime pins. `verifyFresh: false` is the rollback
 * mode: the target lockfile was valid at deploy time, hashes are
 * still pinned, and a wheel yanked from PyPI since shouldn't block
 * the operator from rolling back to a known-good revision.
 *
 * Aborting `signal` stops the compile, which then errs as `transport_failed`.
 */
export async function readManifestLockfile(
  compiler: LockfileCompiler | undefined,
  repo: SkillsRepo,
  gitSha: string,
  manifest: SkillManifest,
  opts: { verifyFresh: boolean; grant?: RegisterGrant; signal?: AbortSignal },
): Promise<Result<LockfileSnapshot | null, LockfileCheckError>> {
  if (manifest.dependencies.length === 0) {
    return ok(null);
  }
  const snapshot = await readLockfileAtSha(repo, manifest.name, gitSha);
  if (snapshot.isErr()) {
    return err({
      kind: "invalid",
      message: `requirements_lock_${snapshot.error.kind}: declared ${manifest.dependencies.length} dependencies but ${snapshot.error.message}. Run 'uv pip compile --generate-hashes --no-header --only-binary :all:' and commit the result; a coding task's verify does both.`,
    });
  }

  if (opts.verifyFresh) {
    const pins = checkRuntimePins(snapshot.value.contents);
    if (pins.isErr()) return err({ kind: "invalid", message: pins.error });
  }

  if (opts.verifyFresh && compiler) {
    const compiled = await compiler.compile(manifest.dependencies, {
      ...(opts.grant && { grant: opts.grant }),
      ...(opts.signal && { signal: opts.signal }),
    });
    if (compiled.isErr()) {
      const { kind, message } = compiled.error;
      return err({ kind, message: `requirements_lock_${kind}: ${message}` });
    }
    if (compiled.value !== snapshot.value.contents) {
      return err({
        kind: "invalid",
        message:
          "requirements_lock_stale: committed requirements.lock differs from a fresh 'uv pip compile --generate-hashes --no-header --only-binary :all:'. Re-run the compile against your declared dependencies and recommit; a coding task's verify does both.",
      });
    }
  }

  return ok({ hash: snapshot.value.hash, contents: snapshot.value.contents });
}
