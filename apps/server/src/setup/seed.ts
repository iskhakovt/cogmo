import type { Result } from "neverthrow";
import {
  type CreateImageModelError,
  type CreateImageProviderError,
  describeImageCatalogError,
} from "../agent/store/errors.js";
import type { AgentStore } from "../agent/store/index.js";
import type { ImageModelCapabilities } from "../agent/store/schema.js";
import type { Transactor } from "../db/index.js";
import { logger } from "../logger.js";
import { FAL_SECRET } from "../secrets/names.js";
import type { SecretsStore } from "../secrets/store/index.js";
import type { TransportStore } from "../transport/store/index.js";

export const DEFAULT_BASE_PROMPT = `You are a personal AI assistant. You are helpful, concise, and direct.

You have access to tools — use them when they help answer the user's question.
If you don't know something and don't have a tool for it, say so honestly.`;

/**
 * Default org profile sees every registered tool. `toolSet` is interpreted as
 * a list of picomatch globs against the merged tool registry (built-ins +
 * skills + MCP); `["*"]` matches every tool name. Empty array = chat-only.
 *
 * Operators who want a curated tool set per profile use `/profile new` /
 * `/profile edit` to set explicit names or per-server globs (e.g.
 * `["memory_*", "mcp__github__*"]`).
 */
const DEFAULT_TOOL_SET = ["*"];

/**
 * Model the default org profile targets before an operator picks their own.
 *
 * Anthropic direct is the adapter with the richest feature support — native
 * token counting (exact compaction budgets rather than a tiktoken estimate)
 * and prompt caching on the system prompt + tool block. Sonnet 5.5 is the tier
 * of that family a personal assistant's mix actually spends its tokens on:
 * chat, recall, summarising and drafting, where the Opus tier's margin is
 * small and its input price is double. `/model` moves a profile to
 * `claude-opus-5-5` for work whose tool chains are long enough that one bad
 * step compounds.
 *
 * The id has to be one the bundled LiteLLM snapshot knows, or every profile
 * starts on the resolver's conservative 128k/4k fallback and compacts far
 * earlier than it needs to; `seed.test.ts` pins that.
 */
export const DEFAULT_PROFILE_MODEL = "claude-sonnet-5-5";

/** Create the default user if none exists. Returns the user ID. */
export async function ensureDefaultUser(
  runInTx: Transactor,
  agentStore: AgentStore,
): Promise<string> {
  return runInTx(async (tx) => {
    const existing = await agentStore.getFirstUser(tx);
    if (existing) return existing.id;
    const { id } = await agentStore.createUser(tx);
    logger.info({ userId: id }, "created default user");
    return id;
  });
}

/**
 * Create the default org profile if none exists. Returns the profile ID. Org profiles have `userId: null` — visible to all users, read-only via Transport.
 *
 * A miss writes through a keyed insert (`.agents/rules/store-pattern.md` → Keyed
 * inserts), so concurrent seeds converge on one profile.
 */
export async function ensureDefaultProfile(
  runInTx: Transactor,
  agentStore: AgentStore,
): Promise<string> {
  return runInTx(async (tx) => {
    const existing = await agentStore.getDefaultProfile(tx);
    if (existing) return existing.id;
    const { kind, id } = await agentStore.insertOrRecoverProfile(tx, {
      userId: null,
      name: "assistant",
      basePrompt: DEFAULT_BASE_PROMPT,
      model: DEFAULT_PROFILE_MODEL,
      toolSet: DEFAULT_TOOL_SET,
    });
    if (kind === "new") logger.info({ profileId: id }, "created default org profile");
    return id;
  });
}

/**
 * Create a single-owner `fixed`-identity channel of `type` + its wildcard
 * identity if none exists. Both the direct (CLI) and web channels are
 * single-owner with the same fixed/wildcard wiring; a future single-owner
 * channel type reuses this directly.
 *
 * A miss writes through a keyed insert (`.agents/rules/store-pattern.md` → Keyed
 * inserts), so concurrent seeds converge on one channel; only the inserting seed
 * creates the wildcard identity.
 */
async function ensureFixedChannel(
  runInTx: Transactor,
  transportStore: TransportStore,
  userId: string,
  type: "direct" | "web",
): Promise<void> {
  await runInTx(async (tx) => {
    const existing = await transportStore.getChannelByType(tx, type);
    if (existing) return;
    const { kind, id: channelId } = await transportStore.insertOrRecoverFixedChannel(tx, type);
    if (kind === "recovered") return;
    await transportStore.createWildcardIdentity(tx, { userId, channelId });
    logger.info({ channelId, type }, "created fixed-identity channel");
  });
}

/** Create the direct channel + wildcard identity if none exists. */
export function ensureDirectChannel(
  runInTx: Transactor,
  transportStore: TransportStore,
  userId: string,
): Promise<void> {
  return ensureFixedChannel(runInTx, transportStore, userId, "direct");
}

/** Create the web channel + wildcard identity if none exists. */
export function ensureWebChannel(
  runInTx: Transactor,
  transportStore: TransportStore,
  userId: string,
): Promise<void> {
  return ensureFixedChannel(runInTx, transportStore, userId, "web");
}

const TELEGRAM_DEFAULT_RULES = [
  "Avoid tables — they don't render on this channel. Use bullet lists instead.",
  "Prefer concise replies. For longer answers, use headings and short paragraphs.",
  "Keep bullet lists to one level of nesting.",
];

/** Seed a channel's default steering rules. Idempotent — skips if its defaults already exist. */
export async function seedChannelRules(
  runInTx: Transactor,
  agentStore: AgentStore,
  channelType: string,
): Promise<void> {
  await runInTx(async (tx) => {
    if (await agentStore.hasChannelDefaults(tx, channelType)) return;

    const rules = channelType === "telegram" ? TELEGRAM_DEFAULT_RULES : [];

    for (const rule of rules) {
      await agentStore.insertSeedRule(tx, {
        rule,
        category: "style",
        channelType,
        priority: 50,
      });
    }

    if (rules.length > 0) {
      logger.info({ channelType, count: rules.length }, "seeded channel steering rules");
    }
  });
}

/** Run all seed steps. Idempotent. */
export async function seedDefaults(
  runInTx: Transactor,
  agentStore: AgentStore,
  transportStore: TransportStore,
): Promise<{ userId: string; profileId: string }> {
  const userId = await ensureDefaultUser(runInTx, agentStore);
  const profileId = await ensureDefaultProfile(runInTx, agentStore);
  await ensureDirectChannel(runInTx, transportStore, userId);
  await ensureWebChannel(runInTx, transportStore, userId);
  return { userId, profileId };
}

// --- Image gen seed (fal defaults) ---

const FAL_DEFAULT_RATIOS: NonNullable<ImageModelCapabilities["aspectRatios"]> = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
];

interface FalDefaultModel {
  name: string;
  modelString: string;
  description: string;
  capabilities: ImageModelCapabilities;
}

/**
 * Canonical curated fal model catalog seeded by `ensureFalImageDefaults`.
 * Mirrors the legacy hardcoded `MODEL_CATALOG` from `src/agent/image-tools.ts`,
 * plus per-model capability metadata that the LLM reads at every turn.
 *
 * Re-seeding via `ON CONFLICT (name) DO NOTHING` preserves operator edits.
 * Adding a new entry takes effect the next time `ensureFalImageDefaults`
 * runs (boot or `pnpm seed-images`); changing an existing entry's
 * description / capabilities here will NOT overwrite a row the operator
 * has already touched.
 */
const FAL_DEFAULT_MODELS: ReadonlyArray<FalDefaultModel> = [
  {
    name: "fal/flux-schnell",
    modelString: "fal-ai/flux/schnell",
    description: "fastest, cheapest, good for quick iteration or drafts",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS], seed: true },
  },
  {
    name: "fal/flux-dev",
    modelString: "fal-ai/flux/dev",
    description: "balanced speed/quality, good default for general use",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS], seed: true },
  },
  {
    name: "fal/flux-pro-v1.1",
    modelString: "fal-ai/flux-pro/v1.1",
    description: "higher quality, detailed scenes and portraits",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS], seed: true },
  },
  {
    name: "fal/flux-pro-ultra",
    modelString: "fal-ai/flux-pro/v1.1-ultra",
    description: "highest quality, longer wait, slower iteration",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS], seed: true },
  },
  {
    name: "fal/imagen4",
    modelString: "fal-ai/imagen4/preview",
    description: "Google Imagen 4 — photorealism, accurate typography, strong prompt adherence",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS] },
  },
  {
    name: "fal/recraft-v3",
    modelString: "fal-ai/recraft/v3/text-to-image",
    description: "best for readable text, logos, vector/illustration, brand assets",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS] },
  },
  {
    name: "fal/ideogram-character",
    modelString: "fal-ai/ideogram/character",
    description: "consistent character across multiple images; strong typography",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS] },
  },
  {
    name: "fal/qwen-image",
    modelString: "fal-ai/qwen-image",
    description: "autoregressive — strong complex text rendering and prompt adherence",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS], seed: true },
  },
  {
    name: "fal/flux-kontext",
    modelString: "fal-ai/flux-pro/kontext",
    description:
      "image editing — modify an existing image (resize, restyle, swap subjects). " +
      "Always pass a `referenceImage` path to the image you're editing.",
    capabilities: { aspectRatios: [...FAL_DEFAULT_RATIOS], seed: true, imageInput: "required" },
  },
];

/**
 * Seed the canonical `fal` image-gen provider and its default model catalog.
 *
 * Behaviour:
 * - If a `fal_api_key` secret already exists, use it.
 * - Else if `envFalApiKey` is set (the legacy `FAL_API_KEY` env var path),
 *   materialize it into a `fal_api_key` secret — dev-convenience continuity
 *   so single-machine setups don't need to run the wizard before seeing
 *   image gen come online.
 * - Else return `{ skipped: true }` — nothing to seed.
 *
 * Once a secret exists, ensure an `image_providers` row named `fal` exists
 * (link to the secret), and upsert the canonical model catalog by `name`.
 * Idempotent: re-running preserves operator edits to existing rows.
 *
 * Throws when the catalog conflicts with the operator's rows (a model whose
 * slug collides with a default's), failing boot until the operator renames
 * one, as a half-seeded catalog would be worse.
 */
export async function ensureFalImageDefaults(deps: {
  runInTx: Transactor;
  agentStore: AgentStore;
  secretsStore: SecretsStore;
  envFalApiKey?: string;
}): Promise<
  | { skipped: true; reason: "no_fal_secret" }
  | { seeded: true; providerCreated: boolean; modelsInserted: number }
> {
  return deps.runInTx(async (tx) => {
    let secretMeta = await deps.secretsStore.getSecretMeta(tx, FAL_SECRET);
    if (!secretMeta && deps.envFalApiKey) {
      const { id } = await deps.secretsStore.putSecret(tx, {
        name: FAL_SECRET,
        plaintext: deps.envFalApiKey,
        description: "fal.ai API key (materialized from FAL_API_KEY env var)",
      });
      secretMeta = { id, name: FAL_SECRET, description: null, validatedAt: null };
      logger.info({ secretId: id }, "materialized fal_api_key from FAL_API_KEY env var");
    }
    if (!secretMeta) return { skipped: true, reason: "no_fal_secret" };

    const existing = await deps.agentStore.findImageProviderByName(tx, "fal");
    const providerId = existing
      ? existing.id
      : orFailBoot(
          await deps.agentStore.createImageProvider(tx, {
            name: "fal",
            type: "fal",
            baseUrl: null,
            secretId: secretMeta.id,
            attrs: {},
          }),
        ).id;

    const inserted = orFailBoot(
      await deps.agentStore.upsertImageModelsByName(
        tx,
        FAL_DEFAULT_MODELS.map((m) => ({
          providerId,
          name: m.name,
          modelString: m.modelString,
          description: m.description,
          capabilities: m.capabilities,
          userSelectable: true,
        })),
      ),
    );
    logger.info(
      { providerId, providerCreated: !existing, modelsInserted: inserted },
      "seeded fal image defaults",
    );
    return { seeded: true, providerCreated: !existing, modelsInserted: inserted };
  });
}

function orFailBoot<T>(result: Result<T, CreateImageProviderError | CreateImageModelError>): T {
  if (result.isErr()) {
    throw new Error(`seeding fal image defaults: ${describeImageCatalogError(result.error)}`);
  }
  return result.value;
}
