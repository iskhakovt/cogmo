import { getMainSha, isAncestor } from "../git-ops.js";
import { readSkillSource } from "../skill-source.js";
import { timeoutSignal } from "../wall-clock.js";
import { advanceMain, runDeployTx } from "./advance-main.js";
import { type DeployDeps, requireRepo } from "./deploy-deps.js";
import { deployFacts } from "./deploy-facts.js";
import { readManifestLockfile } from "./lockfile-check.js";
import { mirrorMain } from "./mirror.js";
import { deployRunAs, type SkillDeployOrigin } from "./origin.js";
import { type RegisterResult, rejectedResult, targetSourceRejection } from "./register-result.js";
import { frontmatterSchemas } from "./schemas.js";

/**
 * How long an approve waits on its lockfile compile: the compile's exec cap
 * (180 s) plus the image wait and sandbox start, which the exec cap does not
 * cover. An approve runs under a keyboard tap or the CLI, so it must answer.
 */
const APPROVE_COMPILE_TIMEOUT_MS = 240_000;

/**
 * Put a pending deploy live: re-check it against main and its source, then
 * advance main onto it in one transaction and mirror main to the remote.
 */
export async function approveDeploy(
  deps: DeployDeps,
  opts: { pendingId: string; origin: SkillDeployOrigin },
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
    return rejectedResult(deploy.gitSha, "non_fast_forward_at_approve_time");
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

  const deadline = timeoutSignal(APPROVE_COMPILE_TIMEOUT_MS);
  const lockfileResult = await readManifestLockfile(
    deps.lockfileCompiler,
    repo,
    deploy.gitSha,
    manifest,
    { verifyFresh: true, signal: deadline },
  );
  // A rejection writes nothing, so a timed-out deploy stays pending and
  // approvable. The deadline is re-checked because an aborted compile
  // reports whatever the abort interrupted.
  if (lockfileResult.isErr()) {
    return rejectedResult(
      deploy.gitSha,
      deadline.aborted
        ? `requirements_lock_transport_failed: the lockfile compile did not finish within ${APPROVE_COMPILE_TIMEOUT_MS / 1000}s; the deploy is still pending`
        : lockfileResult.error.message,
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
        await deps.store.markMainAdvanced(tx, deploy.gitSha);
        await advanceMain(repoPath, deploy.gitSha, { kind: "fast_forward" });
      },
    }),
  );
  if (executed.isErr()) return rejectedResult(deploy.gitSha, "non_fast_forward_at_approve_time");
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
