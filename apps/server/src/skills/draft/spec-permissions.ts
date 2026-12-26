import { describeSecret, secretFacts } from "../deploy/deploy-facts.js";
import type { SkillManifest } from "../types.js";

/** The longest permissions a spec card shows, which leaves a message room for the prose. */
export const SPEC_PERMISSIONS_MAX_CHARS = 2_500;

/**
 * Everything a skill of `manifest` may touch, a line each, as its spec card
 * shows it: never shortened, so a spec whose lines don't fit
 * {@link SPEC_PERMISSIONS_MAX_CHARS} opens no draft (design/skill-drafts.md →
 * The spec). `substituted` while the egress proxy fills bound secrets in.
 */
export function specPermissions(manifest: SkillManifest, substituted: boolean): string[] {
  const { network, dependencies, schedule, resources, budget, cost_per_call_usd: cost } = manifest;
  const listed = (label: string, items: readonly string[]) =>
    items.length === 0 ? [] : [`${label}: ${items.join(", ")}`];
  return [
    `Runs in: the ${manifest.tier} tier${manifest.isolation === undefined ? "" : `, ${manifest.isolation}`}`,
    `Effects: ${manifest.effects.length === 0 ? "none" : manifest.effects.join(", ")}`,
    `Hosts: ${network === undefined ? "none, no network" : network.allow.join(", ")}`,
    ...listed("Secrets", secretFacts(manifest, substituted).map(describeSecret)),
    ...listed("Dependencies", dependencies),
    ...(schedule === undefined
      ? []
      : [`Schedule: ${schedule} — runs as whoever approves the result`]),
    ...listed(
      "Resources",
      Object.entries(resources ?? {}).map(([name, value]) => `${name} ${value}`),
    ),
    ...(cost === 0 ? [] : [`Cost per call: $${cost}`]),
    ...listed(
      "Budget",
      Object.entries(budget ?? {}).map(([name, value]) => `${name} ${value}`),
    ),
  ];
}
