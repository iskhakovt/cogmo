import { access } from "node:fs/promises";
import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource, type SkillSourceError } from "../skill-source.js";
import type { SkillStore } from "../store/index.js";
import { type EgressFinding, readEgressFindings } from "./egress-findings.js";

export interface CheckSkillsEgressDeps {
  runInTx: Transactor;
  store: Pick<SkillStore, "listEnabledSkills">;
  repo: SkillsRepo;
}

/** One live container-tier skill: what the check found, empty for nothing, or why it could not read it. */
export interface SkillEgressReport {
  name: string;
  findings: Result<readonly EgressFinding[], SkillSourceError>;
}

export type CheckSkillsEgressError = { kind: "repo_not_found"; path: string };

/**
 * What each live container-tier skill, at its deployed version, would lose
 * with the egress proxy as its one way out. Reads the skill rows and the bare
 * repo, writes nothing and runs no skill code.
 */
export async function checkSkillsEgress(
  deps: CheckSkillsEgressDeps,
): Promise<Result<readonly SkillEgressReport[], CheckSkillsEgressError>> {
  const { runInTx, store, repo } = deps;
  const live = await runInTx((tx) => store.listEnabledSkills(tx));
  const rows = live.filter((row) => row.tier === "container");
  if (rows.length === 0) return ok([]);
  if (!(await exists(repo.path))) return err({ kind: "repo_not_found", path: repo.path });
  const reports: SkillEgressReport[] = [];
  for (const { name, gitSha } of rows) {
    const source = await readSkillSource(repo, name, gitSha);
    reports.push({
      name,
      findings: source.isErr() ? err(source.error) : ok(await readEgressFindings(source.value)),
    });
  }
  return ok(reports);
}

function exists(path: string): Promise<boolean> {
  return access(path).then(
    () => true,
    () => false,
  );
}
