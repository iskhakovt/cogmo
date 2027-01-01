import { err, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { LockfileSnapshot } from "../deps.js";
import { oweAwaitingDraftWake } from "../draft/owe-wake.js";
import { describeEgressUnavailable, type EgressUnavailable } from "../egress/egress-unavailable.js";
import { getMainSha, isAncestor } from "../git-ops.js";
import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource } from "../skill-source.js";
import type { SkillManifest } from "../types.js";
import { advanceMain, runDeployTx } from "./advance-main.js";
import { type DeployDeps, requireRepo } from "./deploy-deps.js";
import { deployFacts } from "./deploy-facts.js";
import { type DeployOutcome, deployOutcome } from "./load-deploy-outcome.js";
import { type LockfileCheckError, readManifestLockfile } from "./lockfile-check.js";
import { mirrorMain } from "./mirror.js";
import { deployRunAs, type SkillDeployOrigin } from "./origin.js";
import { type RegisterResult, rejectedResult, targetSourceRejection } from "./register-result.js";
import { frontmatterSchemas } from "./schemas.js";
import { type RegisterGrant, withRegisterEgress } from "./with-register-egress.js";

/**
 * How long an approve waits on its lockfile compile: the compile's exec cap
 * (180 s) plus the image wait and sandbox start, which the exec cap does not
 * cover. An approve runs under a keyboard tap or the CLI, so it must answer.
 */
const APPROVE_COMPILE_TIMEOUT_MS = 240_000;

type ApproveLockfileError =
  | LockfileCheckError
  | { kind: "timed_out" }
  /** The egress proxy could not serve the compile. */
  | { kind: "egress_unavailable"; why: EgressUnavailable };

/**
 * The lockfile check, answered by its deadline. At the deadline the compile
 * is aborted and approve stops waiting, whatever the compile would have
 * returned; the compile goes on to delete a session that starts late.
 */
function readLockfileByDeadline(
  deps: DeployDeps,
  repo: SkillsRepo,
  gitSha: string,
  manifest: SkillManifest,
): Promise<Result<LockfileSnapshot | null, ApproveLockfileError>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<Result<never, ApproveLockfileError>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(
        new DOMException(`timed out after ${APPROVE_COMPILE_TIMEOUT_MS}ms`, "TimeoutError"),
      );
      resolve(err({ kind: "timed_out" }));
    }, APPROVE_COMPILE_TIMEOUT_MS);
  });
  const read = (
    grant: RegisterGrant,
  ): Promise<Result<LockfileSnapshot | null, ApproveLockfileError>> =>
    readManifestLockfile(deps.lockfileCompiler, repo, gitSha, manifest, {
      verifyFresh: true,
      grant,
      signal: controller.signal,
    });
  // Without dependencies there is no compile, so nothing to give a way out.
  const checked =
    manifest.dependencies.length === 0
      ? read(undefined)
      : withRegisterEgress<LockfileSnapshot | null, ApproveLockfileError>(
          deps.egress,
          { skillName: manifest.name, tipSha: gitSha },
          (why) => ({ kind: "egress_unavailable", why }),
          ({ installGrant }) => read(installGrant),
        );
  return Promise.race([checked, timedOut]).finally(() => clearTimeout(timer));
}

/** Why an approve is refused once `main` has moved off the deploy's base. */
export const NON_FAST_FORWARD_AT_APPROVE = "non_fast_forward_at_approve_time";

/** Why an approve is refused where its message couldn't show the deploy whole. */
export const MORE_THAN_SHOWN_AT_APPROVE = "more_than_shown_at_approve_time";

/** Whether a deploy's message shows all of it, where it is approved. */
export type ShowsDeployWhole = (outcome: DeployOutcome) => boolean;

/**
 * Put a pending deploy live: re-check it against main and its source, then
 * advance main onto it in one transaction and mirror main to the remote.
 * A chat passes `showsWhole`; the CLI, which shows no message, doesn't.
 */
export async function approveDeploy(
  deps: DeployDeps,
  opts: { pendingId: string; origin: SkillDeployOrigin; showsWhole?: ShowsDeployWhole },
): Promise<RegisterResult> {
  const repo = requireRepo(deps, "approveDeploy");
  const repoPath = repo.path;

  const deploy = await deps.runInTx((tx) => deps.store.getDeployById(tx, opts.pendingId));
  if (!deploy) {
    return rejectedResult("", `deploy_not_found: ${opts.pendingId}`);
  }
  if (deploy.status !== "pending_approval") {
    return rejectedResult(deploy.gitSha, `deploy_not_pending: status is '${deploy.status}'`);
  }

  const skill = await deps.runInTx((tx) => deps.store.getSkillById(tx, deploy.skillId));
  if (!skill) {
    return rejectedResult(deploy.gitSha, "skill_not_found");
  }

  const mainSha = await getMainSha(repoPath);
  // Fast-forward check at approve time too — main may have moved since the
  // approve-tier deploy was created. Repeated under the lock by `advanceMain`.
  if (mainSha && !(await isAncestor(repoPath, mainSha, deploy.gitSha))) {
    return rejectedResult(deploy.gitSha, NON_FAST_FORWARD_AT_APPROVE);
  }

  // Re-read the manifest at deploy.gitSha so executeApprove can write the
  // full set of manifest-derived columns (tier/effects/inputs/outputs/etc.)
  // alongside gitSha. Without this projection the row would still reflect
  // the prior live commit's manifest while pointing at the approved sha,
  // which would silently mismatch tool definitions and ajv input
  // validation against the actual code on disk.
  const source = await readSkillSource(repo, skill.name, deploy.gitSha);
  if (source.isErr()) return rejectedResult(deploy.gitSha, targetSourceRejection(source.error));
  const { manifest, body } = source.value;

  if (manifest.name !== skill.name) {
    return rejectedResult(
      deploy.gitSha,
      `target_skill_mismatch: deploy sha belongs to skill '${manifest.name}', not '${skill.name}'`,
    );
  }

  const shown = deployOutcome("pending_approval", { deploy, skill, manifest });
  if (opts.showsWhole?.(shown) === false) {
    return { ...rejectedResult(deploy.gitSha, MORE_THAN_SHOWN_AT_APPROVE), name: skill.name };
  }

  // The schemas register checked; a row that recorded none has its sha's
  // frontmatter declare them.
  const schemas = deploy.schemas ?? frontmatterSchemas(manifest);
  if (schemas === null) {
    throw new Error(
      `approveDeploy: deploy ${deploy.id} recorded no schemas and ${deploy.gitSha} declares no inputs`,
    );
  }
  const schemaErrors = deps.sourceCache.prevalidate(schemas);
  if (schemaErrors.length > 0) {
    return {
      name: skill.name,
      riskTier: deploy.riskTier,
      status: "rejected",
      gitSha: deploy.gitSha,
      errors: schemaErrors,
    };
  }

  // A rejection writes nothing, so a deploy whose check timed out stays
  // pending and approvable.
  const lockfileResult = await readLockfileByDeadline(deps, repo, deploy.gitSha, manifest);
  if (lockfileResult.isErr()) {
    return rejectedResult(
      deploy.gitSha,
      match(lockfileResult.error)
        .with(
          { kind: "timed_out" },
          () =>
            `requirements_lock_transport_failed: the lockfile compile did not finish within ${APPROVE_COMPILE_TIMEOUT_MS / 1000}s; the deploy is still pending`,
        )
        .with(
          { kind: "egress_unavailable" },
          ({ why }) =>
            `registrar_unavailable: index: ${describeEgressUnavailable(why)}; the deploy is still pending, retry the approve`,
        )
        .with(
          { kind: P.union("transport_failed", "resolver_failed", "invalid") },
          ({ message }) => message,
        )
        .exhaustive(),
    );
  }
  const lockfile = lockfileResult.value;

  const schedule = manifest.schedule ?? null;
  const executed = await runDeployTx(deps.runInTx, (tx) =>
    deps.store.executeApprove(tx, {
      pendingId: opts.pendingId,
      approvedBy: opts.origin.kind === "user" ? opts.origin.actor.identityId : null,
      tier: manifest.tier,
      // Preserve the deploy row's classified tier (which is what the user
      // approved). Re-classifying here could promote an `approve` deploy to a
      // different tier mid-flow, which would be confusing.
      riskTier: deploy.riskTier,
      effects: manifest.effects,
      schedule,
      scheduleNextRunAt: deps.scheduleNextRunAt(schedule),
      lockfileHash: lockfile?.hash ?? null,
      inputs: schemas.inputs,
      outputs: schemas.outputs,
      runAs: deployRunAs(deps.defaultRunAs, opts.origin),
      applyFilesystem: async () => {
        await oweAwaitingDraftWake(tx, deps.drafts, deploy.id);
        await deps.store.markMainAdvanced(tx, deploy.gitSha);
        await advanceMain(repoPath, deploy.gitSha, { kind: "fast_forward" });
      },
    }),
  );
  if (executed.isErr()) return rejectedResult(deploy.gitSha, NON_FAST_FORWARD_AT_APPROVE);
  const result = executed.value;

  if (result.kind === "live") {
    // Warm the source cache with the just-approved manifest so the next
    // listToolDefs / invoke read doesn't re-fetch from git.
    deps.sourceCache.put(deploy.gitSha, { manifest, body }, schemas, lockfile);
    // Mirror the new main SHA to the configured remote — same rationale as
    // register's mirror call.
    await mirrorMain(deps, repoPath, deploy.gitSha);
    return {
      name: result.skill.name,
      riskTier: result.skill.riskTier,
      status: "live",
      gitSha: result.skill.gitSha,
      skillId: result.skill.id,
      deployId: result.deploy.id,
      facts: deployFacts(manifest, result.deploy),
    };
  }
  return rejectedResult(deploy.gitSha, result.kind === "rejected" ? result.reason : result.kind);
}
