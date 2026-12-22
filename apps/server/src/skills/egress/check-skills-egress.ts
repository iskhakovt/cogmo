import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { isGitDir } from "../git-ops.js";
import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource, type SkillSourceError } from "../skill-source.js";
import type { SkillStore } from "../store/index.js";
import { type EgressFinding, readEgressFindings } from "./egress-findings.js";

export interface CheckSkillsEgressDeps {
  runInTx: Transactor;
  store: Pick<SkillStore, "listEnabledSkills" | "getLayoutCommitSha">;
  /** The bare skills repo. */
  repoPath: string;
}

/** Why one skill was not checked. */
export type SkillReadError =
  | SkillSourceError
  /** The read or the parse threw, as on a corrupt object. */
  | { kind: "read_failed"; detail: string };

/** One live container-tier skill: what the check found, empty for nothing, or why it could not read it. */
export interface SkillEgressReport {
  name: string;
  findings: Result<readonly EgressFinding[], SkillReadError>;
}

export type CheckSkillsEgressError =
  | { kind: "repo_not_found"; path: string }
  /** `cogmo serve` records the layout commit at boot, before it reads a skill. */
  | { kind: "layout_not_recorded" };

/**
 * What each live container-tier skill, at its deployed version, would lose
 * with the egress proxy as its one way out. Reads the skill rows and the bare
 * repo, writes nothing and runs no skill code.
 */
export async function checkSkillsEgress(
  deps: CheckSkillsEgressDeps,
): Promise<Result<readonly SkillEgressReport[], CheckSkillsEgressError>> {
  const { runInTx, store, repoPath } = deps;
  const { live, layout } = await runInTx(async (tx) => ({
    live: await store.listEnabledSkills(tx),
    layout: await store.getLayoutCommitSha(tx),
  }));
  const rows = live.filter((row) => row.tier === "container");
  if (rows.length === 0) return ok([]);
  if (!(await isGitDir(repoPath))) return err({ kind: "repo_not_found", path: repoPath });
  if (layout === null) return err({ kind: "layout_not_recorded" });
  const repo: SkillsRepo = { path: repoPath, layoutCommitSha: async () => layout };
  const reports: SkillEgressReport[] = [];
  for (const { name, gitSha } of rows) {
    reports.push({ name, findings: await readFindings(repo, name, gitSha) });
  }
  return ok(reports);
}

/** One skill's findings; a throw is its own failure, so the others are still checked. */
async function readFindings(
  repo: SkillsRepo,
  name: string,
  gitSha: string,
): Promise<SkillEgressReport["findings"]> {
  try {
    const source = await readSkillSource(repo, name, gitSha);
    return source.isErr() ? err(source.error) : ok(await readEgressFindings(source.value));
  } catch (e) {
    return err({ kind: "read_failed", detail: e instanceof Error ? e.message : String(e) });
  }
}
