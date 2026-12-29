/**
 * Names of the `secrets` rows that hold provider, web-tool, tool server and
 * skill keys and the egress proxy's CA (design/infrastructure.md → Secret
 * names). A provider's row carries its kind as a prefix, so no provider name
 * an operator picks can reach another row.
 */

/** Web search. */
export const TAVILY_SECRET = "tavily_api_key";
/** The built-in fal image provider, seeded at boot from this row. */
export const FAL_SECRET = "fal_api_key";
/** `web_answer`, when no LLM provider named `openrouter` holds the key. */
export const OPENROUTER_SECRET = "openrouter_api_key";

/** The row holding an LLM provider's API key. */
export function llmProviderSecretName(providerName: string): string {
  return `llm_provider:${providerName}`;
}

/**
 * The row holding an image provider's API key. The built-in fal provider keeps
 * the row its seed reads.
 */
export function imageProviderSecretName(provider: { name: string; type: string }): string {
  return provider.type === "fal" && provider.name === "fal"
    ? FAL_SECRET
    : `image_provider:${provider.name}`;
}

/** The secret of an egress CA generation, which is the proxy's own and never a skill's. */
export function egressCaSecretName(generation: number): string {
  return `egress-ca/${generation}`;
}

export function isEgressCaSecret(name: string): boolean {
  return /^egress-ca\/\d+$/.test(name);
}

/**
 * Whether the name is in the namespace of MCP servers' own secrets,
 * `mcp:<server>:<key>`. No provider or web tool has its key there; a skill
 * whose manifest names one can read it.
 */
export function isMcpSecret(name: string): boolean {
  return name.startsWith("mcp:");
}

/**
 * Whether the name is one an operator may give a skill's own secret,
 * `skill:<key>`. Nothing of Cogmo's has its key there. The key's form is
 * narrow so that a slip is refused, since no manifest is at hand to check it.
 */
export function isSkillSecret(name: string): boolean {
  return /^skill:[a-z0-9][a-z0-9_-]{0,63}$/.test(name);
}
