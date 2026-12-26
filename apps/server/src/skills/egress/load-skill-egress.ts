import { type BoundSecret, boundSecrets } from "../secret-binding.js";
import type { SkillsRepo } from "../skill-files.js";
import { readSkillSource } from "../skill-source.js";
import type { SkillManifest } from "../types.js";

/** What a skill's manifest says of its egress. */
export interface SkillEgressPolicy {
  /** `network.allow`; empty without a `network` block. */
  allow: ReadonlyArray<string>;
  tier: SkillManifest["tier"];
  /** The secrets the proxy fills in. */
  bound: ReadonlyArray<BoundSecret>;
}

/**
 * Reads the egress policy of a skill as committed at a sha, once per version: a
 * commit never changes, and there are as many entries as versions that ran.
 */
export function skillEgressLoader(
  repo: SkillsRepo,
): (name: string, gitSha: string) => Promise<SkillEgressPolicy> {
  const loaded = new Map<string, SkillEgressPolicy>();
  return async (name, gitSha) => {
    const version = `${name}@${gitSha}`;
    const known = loaded.get(version);
    if (known !== undefined) return known;
    const source = await readSkillSource(repo, name, gitSha);
    if (source.isErr()) {
      throw new Error(`skill ${version} cannot be read: ${source.error.kind}`);
    }
    const { network, tier, secrets } = source.value.manifest;
    const policy = { allow: network?.allow ?? [], tier, bound: boundSecrets(secrets) };
    loaded.set(version, policy);
    return policy;
  };
}
