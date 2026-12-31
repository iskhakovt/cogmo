/**
 * Add an LLM provider — domain use case shared by the setup wizard,
 * non-interactive setup and `cogmo provider add`.
 *
 * Persists the encrypted secret and inserts the `llm_providers` row in one
 * transaction. Returns the new provider id so the caller can chain a
 * model-routing add against it, or `Err` for a taken name, having written
 * nothing.
 *
 * The caller checks the key first (`llm/validate-provider-key.ts`) and decides
 * what a failed check means. The credentials are saved whatever it says: a
 * corporate gateway might legitimately not respond to `/v1/models` while still
 * serving chat completions, and we don't want to lock operators out of those.
 *
 * An OpenAI-compatible row gets a cache dialect: the caller's, or the one
 * its base URL's host implies (`cacheDialectForBaseUrl`).
 */
import type { Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { commitIfOk } from "../../db/transactor.js";
import { type CacheDialect, cacheDialectForBaseUrl } from "../../llm/cache-dialect.js";
import type { KeyValidation } from "../../llm/validate-provider-key.js";
import { llmProviderSecretName } from "../../secrets/names.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import type { LlmProviderNameTaken } from "../store/errors.js";
import type { LlmProviderStore } from "../store/index.js";
import type { ProviderAttrs } from "../store/schema.js";

export type AdapterType = "anthropic" | "openai_compatible";

export interface AddProviderArgs {
  /** Display name (also names the secret, `llmProviderSecretName`). */
  name: string;
  /** Adapter the resolver builds for this provider. */
  type: AdapterType;
  /** Required for `openai_compatible`; optional for `anthropic` (SDK default). */
  baseUrl?: string;
  apiKey: string;
  /**
   * Which caching hints an `openai_compatible` endpoint takes. Omitted, the
   * base URL's host decides — for an endpoint behind a proxy, say so here.
   */
  cacheDialect?: CacheDialect;
  /** What the caller's live check of the key said; only a valid key is marked so. */
  validation: KeyValidation;
}

export interface AddProviderDeps {
  runInTx: Transactor;
  agentStore: LlmProviderStore;
  secretsStore: SecretsStore;
}

export interface AddProviderResult {
  providerId: string;
  secretId: string;
}

export async function addProvider(
  deps: AddProviderDeps,
  args: AddProviderArgs,
): Promise<Result<AddProviderResult, LlmProviderNameTaken>> {
  const secretName = llmProviderSecretName(args.name);

  // The secret upsert is keyed on the provider's name, so a taken name must
  // not commit it: that would rotate the existing provider's key.
  return commitIfOk(deps.runInTx, async (tx) => {
    const { id: secretId } = await deps.secretsStore.putSecret(tx, {
      name: secretName,
      plaintext: args.apiKey,
      description: `API key for ${args.name}`,
    });
    if (args.validation.valid) {
      await deps.secretsStore.markValidated(tx, secretName);
    }
    const provider = await deps.agentStore.createProvider(tx, {
      name: args.name,
      type: args.type,
      ...(args.baseUrl && { baseUrl: args.baseUrl }),
      secretId,
      attrs: providerAttrs(args),
    });
    return provider.map(({ id }) => ({ providerId: id, secretId }));
  });
}

function providerAttrs(args: AddProviderArgs): ProviderAttrs {
  if (args.type === "anthropic") return {};
  if (args.cacheDialect) return { cacheDialect: args.cacheDialect };
  return { cacheDialect: args.baseUrl ? cacheDialectForBaseUrl(args.baseUrl) : "none" };
}
