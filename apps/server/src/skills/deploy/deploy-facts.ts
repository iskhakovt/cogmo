import type { SkillRiskReason } from "../risk-reasons.js";
import { boundSecrets, secretName } from "../secret-binding.js";
import type { SkillDeployRow } from "../store/index.js";
import type { SkillEffect, SkillManifest } from "../types.js";

/** A declared secret as a message lists it. */
export interface SecretFact {
  name: string;
  /** The one destination the egress proxy sends its value to; null where the skill gets the value. */
  boundTo: string | null;
}

/** What the skill receives of each secret `manifest` declares; `substituted` while the proxy fills bound ones in. */
export function secretFacts(manifest: SkillManifest, substituted: boolean): SecretFact[] {
  const destinations = new Map(
    substituted
      ? boundSecrets(manifest.secrets).map(({ name, binding }) => [name, binding.destination])
      : [],
  );
  return manifest.secrets.map((secret) => ({
    name: secretName(secret),
    boundTo: destinations.get(secretName(secret)) ?? null,
  }));
}

/** `secret` in a message's words. */
export function describeSecret({ name, boundTo }: SecretFact): string {
  return `${name} (${boundTo === null ? "raw" : `only to ${boundTo} while the egress proxy is on`})`;
}

/**
 * What a deploy outcome tells the user about the version it concerns
 * (design/skills-deploy.md → Notifications and undo): what the manifest declares,
 * what the classifier detected, and why it got its tier.
 */
export interface DeployFacts {
  description: string;
  effects: { declared: readonly SkillEffect[]; detected: readonly SkillEffect[] };
  /** The manifest's `network.allow`; empty without a `network:` block. */
  hosts: readonly string[];
  /**
   * Each declared secret, with the one destination the egress proxy sends it
   * to; null for a raw one, whose value the skill gets. As the proxy was at
   * register: a run while it is off gets every value raw.
   */
  secrets: readonly SecretFact[];
  dependencies: readonly string[];
  schedule: string | null;
  reasons: readonly SkillRiskReason[];
  /** The live version the deploy replaces; null when none was live before it. */
  priorGitSha: string | null;
}

/**
 * The live version `deploy` replaced when it is an edit, one that replaced a
 * different version; null for a first deploy and for one that put the live
 * sha back live (a disabled skill registered again at its own version).
 */
export function replacedGitSha(deploy: {
  gitSha: string;
  priorGitSha: string | null;
}): string | null {
  return deploy.priorGitSha === deploy.gitSha ? null : deploy.priorGitSha;
}

/** The facts of `deploy`, whose version `manifest` is the manifest of. */
export function deployFacts(manifest: SkillManifest, deploy: SkillDeployRow): DeployFacts {
  const log = deploy.classifierLog;
  return {
    description: manifest.description,
    effects: { declared: [...log.declared_effects], detected: [...log.detected_effects] },
    hosts: [...(manifest.network?.allow ?? [])],
    secrets: secretFacts(manifest, log.capabilities?.bindingsSubstituted === true),
    dependencies: [...manifest.dependencies],
    schedule: manifest.schedule ?? null,
    reasons: [...log.reasons],
    priorGitSha: deploy.priorGitSha,
  };
}
