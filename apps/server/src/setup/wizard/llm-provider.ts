/**
 * Wizard step: the LLM provider — type, base URL and API key, validated before
 * anything is written and stored through the same `addProvider` as `cogmo
 * provider add`.
 */

import * as p from "@clack/prompts";
import { addProvider, validateProviderKey } from "../../agent/provider/add-provider.js";
import { describeLlmCatalogError } from "../../agent/store/errors.js";
import { defaultCacheDialect, PROVIDER_BASE_URLS, type ProviderType } from "../providers.js";
import { stepAddModelsForProvider, stepAddModelToExisting } from "./llm-models.js";
import { cancelGuard, WizardCancelled, type WizardDeps } from "./step.js";

// --- Provider UI metadata (canonical types/URLs come from providers.ts) ---

const PROVIDER_OPTIONS: ReadonlyArray<{
  value: ProviderType;
  label: string;
  hint: string;
}> = [
  { value: "anthropic", label: "Anthropic (Claude)", hint: "direct API access" },
  {
    value: "openrouter",
    label: "OpenRouter",
    hint: "access Claude, GPT, and others via one key",
  },
  { value: "openai", label: "OpenAI (GPT)", hint: "direct API access" },
  {
    value: "custom",
    label: "Custom (OpenAI-compatible)",
    hint: "any endpoint with /v1/chat/completions",
  },
];

const PROVIDER_HELP: Partial<Record<ProviderType, { url: string; path: string; keyName: string }>> =
  {
    anthropic: {
      url: "https://console.anthropic.com/",
      path: "Settings → API Keys → Create Key",
      keyName: "cogmo",
    },
    openrouter: {
      url: "https://openrouter.ai/settings/keys",
      path: "Create Key",
      keyName: "cogmo",
    },
    openai: {
      url: "https://platform.openai.com/api-keys",
      path: "Create new secret key",
      keyName: "cogmo",
    },
  };

export async function stepConfigureProvider(deps: WizardDeps): Promise<void> {
  const existing = await deps.runInTx((tx) => deps.agentStore.listProviders(tx));

  let replacing = false;

  if (existing.length > 0) {
    const names = existing.map((p) => p.name).join(", ");
    const action = await p.select({
      message: `LLM provider configured: ${names}. What would you like to do?`,
      options: [
        { value: "keep", label: "Keep current configuration" },
        { value: "add", label: "Add another provider" },
        { value: "add-model", label: "Add a model to an existing provider" },
        { value: "replace", label: "Replace existing provider" },
      ],
    });
    cancelGuard(action);
    if (action === "keep") return;
    if (action === "add-model") {
      await stepAddModelToExisting(deps, existing);
      return;
    }
    replacing = action === "replace";
  }

  const providerType = cancelGuard(
    await p.select({
      message: "Choose your LLM provider:",
      options: [...PROVIDER_OPTIONS],
    }),
  );

  const help = PROVIDER_HELP[providerType];
  if (help) {
    p.note(
      `Visit ${help.url}\n→ ${help.path}\nWe recommend naming it "${help.keyName}"`,
      "Where to get your API key",
    );
  }

  let baseUrl = PROVIDER_BASE_URLS[providerType];

  if (providerType === "custom") {
    baseUrl = cancelGuard(
      await p.text({
        message: "Base URL (e.g., https://api.example.com/v1):",
        validate: (v) => {
          if (!v?.startsWith("http")) return "Must start with http:// or https://";
          return undefined;
        },
      }),
    );
  }

  const apiKey = cancelGuard(
    await p.password({
      message: "Paste your API key:",
      validate: (v) => {
        if (!v || v.length < 10) return "API key seems too short";
        return undefined;
      },
    }),
  );

  const adapterType = providerType === "anthropic" ? "anthropic" : "openai_compatible";
  if (adapterType === "openai_compatible" && !baseUrl) {
    throw new Error(`Base URL required for ${providerType} but not set`);
  }

  const s = p.spinner();
  s.start("Validating API key...");
  const endpoint = { type: adapterType, ...(baseUrl && { baseUrl }), apiKey } as const;
  const validation = await retryPrompt(
    () => validateProviderKey(endpoint),
    `validate the "${providerType}" API key`,
  );
  if (validation.valid) {
    s.stop("API key validated.");
  } else {
    s.stop(`Validation warning: ${validation.error ?? "unknown"}`);
    const proceed = await p.confirm({ message: "Save anyway and continue with model setup?" });
    if (!cancelGuard(proceed)) return;
  }

  // Only now that the new key is to be saved, so a run that stops above keeps
  // the providers it was to replace.
  if (replacing) {
    for (const prov of existing) {
      await deps.runInTx((tx) => deps.agentStore.deleteProvider(tx, prov.id));
    }
  }

  const cacheDialect = defaultCacheDialect(providerType, undefined);
  const added = await retryPrompt(
    () =>
      addProvider(deps, {
        name: providerType,
        ...endpoint,
        ...(cacheDialect && { cacheDialect }),
        validation,
      }),
    `add provider "${providerType}"`,
  );
  if (added.isErr()) {
    p.log.error(`Failed to add provider: ${describeLlmCatalogError(added.error)}`);
    return;
  }
  const { providerId } = added.value;

  // Pick + register at least one model for this provider. Loops so the
  // operator can add multiple models in one wizard pass; CLI covers the
  // post-setup case.
  await stepAddModelsForProvider(deps, {
    adapterType,
    baseUrl: baseUrl ?? "",
    apiKey,
    providerId,
    providerLabel: providerType,
  });

  p.log.success(`Provider "${providerType}" configured.`);
}

/**
 * Wrap an external-API call with `retry / abort` prompts on failure. Abort
 * throws `WizardCancelled`, ending the setup run.
 */
async function retryPrompt<T>(fn: () => Promise<T>, label: string): Promise<T> {
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      p.log.error(`Failed to ${label}: ${err instanceof Error ? err.message : String(err)}`);
      const next = await p.select({
        message: "What would you like to do?",
        options: [
          { value: "retry", label: "Retry" },
          { value: "abort", label: "Abort" },
        ],
      });
      cancelGuard(next);
      if (next === "retry") continue;
      throw new WizardCancelled();
    }
  }
}
