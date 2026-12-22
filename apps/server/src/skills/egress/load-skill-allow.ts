import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource } from "../skill-source.js";

/**
 * Reads `network.allow` of a skill as committed at a sha, once per version: a
 * commit never changes, and there are as many entries as versions that ran.
 */
export function skillAllowLoader(
  repo: SkillsRepo,
): (name: string, gitSha: string) => Promise<ReadonlyArray<string>> {
  const loaded = new Map<string, ReadonlyArray<string>>();
  return async (name, gitSha) => {
    const version = `${name}@${gitSha}`;
    const known = loaded.get(version);
    if (known !== undefined) return known;
    const source = await readSkillSource(repo, name, gitSha);
    if (source.isErr()) {
      throw new Error(`skill ${version} cannot be read: ${source.error.kind}`);
    }
    const allow = source.value.manifest.network?.allow ?? [];
    loaded.set(version, allow);
    return allow;
  };
}
