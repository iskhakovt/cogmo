import { match } from "ts-pattern";
import { readSkillSource } from "../skill-source.js";
import type { SkillDeployRow, SkillRiskTier, SkillRow } from "../store/index.js";
import type { SkillManifest } from "../types.js";
import { type DeployDeps, requireRepo } from "./deploy-deps.js";
import { type DeployFacts, deployFacts } from "./deploy-facts.js";

/** What a deploy's message shows (design/skills-deploy.md → Notifications and undo). */
export interface DeployOutcome {
  status: "live" | "pending_approval";
  skillId: string;
  deployId: string;
  skillName: string;
  riskTier: SkillRiskTier;
  gitSha: string;
  facts: DeployFacts;
}

/** What `deploy`'s message shows, with `manifest` the one of its version. */
export function deployOutcome(
  status: DeployOutcome["status"],
  { deploy, skill, manifest }: { deploy: SkillDeployRow; skill: SkillRow; manifest: SkillManifest },
): DeployOutcome {
  return {
    status,
    skillId: skill.id,
    deployId: deploy.id,
    skillName: skill.name,
    riskTier: deploy.riskTier,
    gitSha: deploy.gitSha,
    facts: deployFacts(manifest, deploy),
  };
}

/**
 * A deploy as its row stands, with the facts of its version's manifest; null
 * when it has no message: a denied deploy, a rollback's row, and a live one
 * that is no longer the skill's current deploy, whose Disable would act
 * on the skill as it now stands. Register read the manifest and committed the row before it
 * returned the id, so a row or a manifest that doesn't read throws.
 */
export async function loadDeployOutcome(
  deps: Pick<DeployDeps, "store" | "runInTx" | "skillsRepo">,
  deployId: string,
): Promise<DeployOutcome | null> {
  const repo = requireRepo(deps, "loadDeployOutcome");
  const { deploy, skill, currentId } = await deps.runInTx(async (tx) => {
    const row = await deps.store.getDeployById(tx, deployId);
    return {
      deploy: row,
      skill: row && (await deps.store.getSkillById(tx, row.skillId)),
      currentId: row && (await deps.store.getCurrentDeployId(tx, row.skillId)),
    };
  });
  if (!deploy || !skill) throw new Error(`skill deploy ${deployId} has no row or no skill`);
  return match(deploy.status)
    .returnType<Promise<DeployOutcome | null>>()
    .with("live", "pending_approval", async (status) => {
      if (status === "live" && currentId !== deploy.id) return null;
      const source = await readSkillSource(repo, skill.name, deploy.gitSha);
      if (source.isErr()) {
        throw new Error(`skill deploy ${deployId}'s source does not read: ${source.error.kind}`);
      }
      return deployOutcome(status, { deploy, skill, manifest: source.value.manifest });
    })
    .with("denied", "rolled_back", async () => null)
    .exhaustive();
}
