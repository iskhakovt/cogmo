import { type DeployDeps, requireRepo } from "../deploy/deploy-deps.js";
import { secretName } from "../secret-binding.js";
import { renderSkillResult } from "../skill-result.js";
import { readSkillSource } from "../skill-source.js";

/** A successful run's result as its message carries it, and who the run acted for. */
export interface LoadedRunResult {
  skillName: string;
  userId: string;
  profileId: string;
  /** The rendered output, the skill's secrets masked in it. */
  text: string;
}

/**
 * What run `runId`'s message says. The secrets masked are those its manifest
 * declared at the sha it ran, with their stored values; one that isn't stored
 * was never given to the skill. The run's finish owed the message, so a run or
 * a manifest that doesn't read throws.
 */
export async function loadRunResult(
  deps: Pick<DeployDeps, "store" | "runInTx" | "skillsRepo" | "secretsStore">,
  runId: string,
): Promise<LoadedRunResult> {
  const repo = requireRepo(deps, "loadRunResult");
  const { run, skill } = await deps.runInTx(async (tx) => {
    const row = await deps.store.getRun(tx, runId);
    return { run: row, skill: row && (await deps.store.getSkillById(tx, row.skillId)) };
  });
  if (!run || !skill || run.status !== "success") {
    throw new Error(`skill run ${runId} has no result to send`);
  }
  const { gitSha, runAsUserId, runAsProfileId } = run;
  if (gitSha === null || runAsUserId === null || runAsProfileId === null) {
    throw new Error(`skill run ${runId} doesn't say what ran, or for whom`);
  }
  const source = await readSkillSource(repo, skill.name, gitSha);
  if (source.isErr()) {
    throw new Error(`skill run ${runId}'s source does not read: ${source.error.kind}`);
  }
  const declared = source.value.manifest.secrets.map(secretName);
  const secrets = await deps.runInTx(async (tx) => {
    const values: string[] = [];
    for (const name of declared) {
      const value = await deps.secretsStore.getSecret(tx, name);
      if (value !== undefined) values.push(value);
    }
    return values;
  });
  return {
    skillName: skill.name,
    userId: runAsUserId,
    profileId: runAsProfileId,
    text: renderSkillResult(run.output, secrets),
  };
}
