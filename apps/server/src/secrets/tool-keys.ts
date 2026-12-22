/** The web tools' credentials, resolved once at boot. */

import type { Transactor } from "../db/index.js";
import { llmProviderSecretName, OPENROUTER_SECRET, TAVILY_SECRET } from "./names.js";
import type { SecretsStore } from "./store/index.js";

export interface ToolKeys {
  tavilyKey: string | undefined;
  openrouterKey: string | undefined;
}

/**
 * Each key from the database, else from its env fallback. `web_answer` shares
 * the key of the LLM provider named `openrouter`, ahead of a row of its own.
 */
export async function resolveToolKeys(
  deps: { runInTx: Transactor; secretsStore: Pick<SecretsStore, "getSecret"> },
  fallback: ToolKeys,
): Promise<ToolKeys> {
  return deps.runInTx(async (tx) => ({
    tavilyKey: (await deps.secretsStore.getSecret(tx, TAVILY_SECRET)) ?? fallback.tavilyKey,
    openrouterKey:
      (await deps.secretsStore.getSecret(tx, llmProviderSecretName("openrouter"))) ??
      (await deps.secretsStore.getSecret(tx, OPENROUTER_SECRET)) ??
      fallback.openrouterKey,
  }));
}
