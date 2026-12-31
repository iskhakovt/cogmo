/**
 * Add an LLM provider — domain use case shared by the setup wizard,
 * non-interactive setup and `cogmo provider add`.
 *
 * Validates the supplied API key against the provider's `/v1/models` (or
 * Anthropic's equivalent), persists the encrypted secret, and inserts the
 * `llm_providers` row in one transaction. Returns the new provider id so the
 * caller can chain a model-routing add against it, or `Err` for a taken name,
 * having written nothing.
 *
 * Validation is best-effort: the credentials are saved whatever it says, and
 * the caller surfaces a warning when the live check fails. A corporate gateway
 * might legitimately not respond to `/v1/models` while still serving chat
 * completions, and we don't want to lock operators out of those. A caller that
 * asks before it saves (the wizard) runs `validateProviderKey` itself and
 * passes the result.
 *
 * An OpenAI-compatible row gets a cache dialect: the caller's, or the one
 * its base URL's host implies (`cacheDialectForBaseUrl`).
 */
import type { Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import { commitIfOk } from "../../db/transactor.js";
import { type CacheDialect, cacheDialectForBaseUrl } from "../../llm/cache-dialect.js";
import { llmProviderSecretName } from "../../secrets/names.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import {
  type ValidationResult,
  validateAnthropicKey,
  validateOpenAICompatibleKey,
} from "../../setup/validate.js";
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
  /**
   * The key's validation, when the caller has already checked it: the wizard
   * asks before it saves a key that failed, and non-interactive setup validates
   * every credential before it writes anything. Omitted, the key is checked
   * live here.
   */
  validation?: ValidationResult;
}

export interface AddProviderDeps {
  runInTx: Transactor;
  agentStore: LlmProviderStore;
  secretsStore: SecretsStore;
}

export interface AddProviderResult {
  providerId: string;
  secretId: string;
  /** The key's validation, the caller's or the live check's. `valid: false` doesn't block the save. */
  validation: ValidationResult;
}

export async function addProvider(
  deps: AddProviderDeps,
  args: AddProviderArgs,
): Promise<Result<AddProviderResult, LlmProviderNameTaken>> {
  const validation = args.validation ?? (await validateProviderKey(args));
  const secretName = llmProviderSecretName(args.name);

  // The secret upsert is keyed on the provider's name, so a taken name must
  // not commit it: that would rotate the existing provider's key.
  const created = await commitIfOk(deps.runInTx, async (tx) => {
    const { id: secretId } = await deps.secretsStore.putSecret(tx, {
      name: secretName,
      plaintext: args.apiKey,
      description: `API key for ${args.name}`,
    });
    if (validation.valid) {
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

  return created.map((ids) => ({ ...ids, validation }));
}

function providerAttrs(args: AddProviderArgs): ProviderAttrs {
  if (args.type === "anthropic") return {};
  if (args.cacheDialect) return { cacheDialect: args.cacheDialect };
  return { cacheDialect: args.baseUrl ? cacheDialectForBaseUrl(args.baseUrl) : "none" };
}

/** Check a provider's key live, storing nothing. */
export async function validateProviderKey(
  args: Pick<AddProviderArgs, "type" | "baseUrl" | "apiKey">,
): Promise<ValidationResult> {
  if (args.type === "anthropic") {
    return validateAnthropicKey(args.apiKey, args.baseUrl);
  }
  if (!args.baseUrl) {
    return { valid: false, error: "openai_compatible providers require a base URL" };
  }
  return validateOpenAICompatibleKey(args.apiKey, args.baseUrl);
}
