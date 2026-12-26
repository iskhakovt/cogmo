import { describeSecret, secretFacts } from "../deploy/deploy-facts.js";
import type { SkillManifest } from "../types.js";

/** The longest permissions a spec card shows, which leaves a message room for the prose. */
export const SPEC_PERMISSIONS_MAX_CHARS = 2_500;

/** What the deployment makes of a manifest as the card is written. */
interface DeploymentAtCard {
  /** Whether skills run behind the egress proxy, which holds them to their hosts and fills bound secrets in. */
  proxied: boolean;
  /** The names Cogmo stores a value for. */
  stored: ReadonlySet<string>;
}

/** How long {@link specPermissions} gets at most, whatever the proxy and the store are when the card is posted. */
export function specPermissionsLength(manifest: SkillManifest): number {
  const lengths = [true, false].map(
    (proxied) => specPermissions(manifest, { proxied, stored: new Set() }).join("\n").length,
  );
  return Math.max(...lengths);
}

/**
 * Everything a skill of `manifest` may touch, a line each, as its spec card
 * shows it: never shortened, so a spec whose lines don't fit
 * {@link SPEC_PERMISSIONS_MAX_CHARS} opens no draft (design/skill-drafts.md →
 * The spec).
 */
export function specPermissions(
  manifest: SkillManifest,
  { proxied, stored }: DeploymentAtCard,
): string[] {
  const { network, dependencies, schedule, resources, budget, cost_per_call_usd: cost } = manifest;
  const listed = (label: string, items: readonly string[]) =>
    items.length === 0 ? [] : [`${label}: ${items.join(", ")}`];
  return [
    `Runs in: the ${manifest.tier} tier${manifest.isolation === undefined ? "" : `, ${manifest.isolation}`}`,
    `Effects: ${manifest.effects.length === 0 ? "none" : manifest.effects.join(", ")}`,
    `Hosts: ${network === undefined ? "none" : network.allow.join(", ")}`,
    ...(manifest.tier === "container" && !proxied
      ? ["The egress proxy is off, so the skill's own code can reach any host"]
      : []),
    ...listed(
      "Secrets",
      secretFacts(manifest, proxied).map((secret) =>
        stored.has(secret.name)
          ? describeSecret(secret)
          : `${describeSecret(secret)} [not stored yet]`,
      ),
    ),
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
