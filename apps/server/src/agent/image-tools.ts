import { APICallError, generateImage } from "ai";
import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import { z } from "zod";
import type { ImageModelWithProvider } from "../agent/store/index.js";
import { type ImageProvider, openAiCompatibleOptionsKey } from "../llm/image-providers.js";
import { providerErrorCode } from "../llm/provider-error-code.js";
import { logger } from "../logger.js";
import type { AttachmentStore } from "../transport/attachment-store.js";
import { loggableError } from "../util/loggable-error.js";
import { withRetry } from "../util/with-retry.js";
import { type ProbeFailure, probeImage } from "./attachments/normalize-image.js";
import type {
  ConversationImageError,
  ReadConversationImage,
} from "./attachments/read-conversation-image.js";
import { writeGeneratedObject } from "./generated-objects.js";
import {
  detectImageFailure,
  type ImageFailure,
  ImageGenerationFailedError,
} from "./image-failure.js";
import { defineTool, reject, type ToolRejection, type ToolSpec } from "./tools.js";

/**
 * The shape returned by the `generate_image` tool's text result (JSON-encoded).
 *
 * Two consumers parse this payload — the orchestrator's batch path
 * (`extractGeneratedImages`) and the Telegram stream handle (mid-stream
 * `sendPhoto`). Keep this contract in one place so any field change
 * touches both consumers via the type system.
 */
const GeneratedImagePayloadSchema = z.object({
  path: z.string(),
  mediaType: z.string(),
  /**
   * Model the LLM picked, in the canonical form stored as the row's `name`
   * (e.g. `fal-ai/flux-pro`) — **not** the slug we hand to the LLM (see
   * `imageModelSlug`). Informational — not used by delivery. Operators
   * reading logs / future analytics consumers want the canonical identifier.
   * A non-string value is dropped rather than failing the payload.
   */
  model: z.string().optional().catch(undefined),
});

export type GeneratedImagePayload = z.infer<typeof GeneratedImagePayloadSchema>;

/**
 * Parse and validate a `generate_image` tool_result body.
 *
 * Returns `null` on any failure (non-JSON, missing/wrong-typed fields).
 * Callers silently skip null results — the contract is convention-based,
 * and a malformed payload from a future or failed tool call shouldn't
 * crash delivery.
 */
export function parseGeneratedImagePayload(raw: string): GeneratedImagePayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const payload = GeneratedImagePayloadSchema.safeParse(parsed);
  if (!payload.success) return null;
  const { path, mediaType, model } = payload.data;
  return { path, mediaType, ...(model !== undefined && { model }) };
}

/**
 * Slug derived from a model name for use in the LLM-facing tool schema.
 *
 * xAI's grok-* family compiles tool JSON Schema into a constrained-decoding
 * grammar server-side; the grammar compiler rejects any `enum` literal that
 * contains `/` (see https://github.com/vercel/ai/issues/8024 and
 * https://github.com/zed-industries/zed/issues/34185 for the broader cluster).
 * Stripping the provider prefix gives us a slash-free identifier that's
 * still unique within a typical catalog (and `createImageTools` verifies
 * uniqueness at registration so collisions surface at boot, not at the
 * user's first turn).
 */
export function imageModelSlug(name: string): string {
  const idx = name.lastIndexOf("/");
  return idx === -1 ? name : name.slice(idx + 1);
}

/**
 * Build the LLM-facing tool description from the loaded model catalog.
 * Each user-selectable model contributes one line with its `description`
 * and the ratios it accepts (or "fixed size" when `capabilities.aspectRatios`
 * is absent/empty). Models that accept a reference image carry a
 * `[needs reference image]` / `[optional reference image]` hint so the LLM
 * knows when to populate `referenceImage`. Models that accept a negative
 * prompt carry a `[supports negativePrompt]` hint. The prose ending is
 * constant across deployments.
 */
function buildToolDescription(
  models: ReadonlyArray<ImageModelWithProvider>,
  anyImageInput: boolean,
  anyNegativePrompt: boolean,
): string {
  const lines = models.map((m) => {
    const ratios = m.capabilities.aspectRatios;
    const ratioHint =
      ratios && ratios.length > 0 ? ` (ratios: ${ratios.join(", ")})` : " (fixed size)";
    const imageInputHint =
      m.capabilities.imageInput === "required"
        ? " [needs reference image]"
        : m.capabilities.imageInput === "optional"
          ? " [optional reference image]"
          : "";
    const negativePromptHint =
      m.capabilities.negativePrompt === true ? " [supports negativePrompt]" : "";
    return `- \`${imageModelSlug(m.name)}\` — ${m.description}${ratioHint}${imageInputHint}${negativePromptHint}`;
  });
  const referenceImageNote = anyImageInput
    ? [
        "",
        "For models marked `[needs reference image]` or `[optional reference image]`, " +
          "pass `referenceImage` — an AttachmentStore path: the one in a user image's " +
          "`Image <n>: <path>` label, or `generated/xyz.png` from an image you previously " +
          "generated. The `prompt` describes the edit; the reference image is what " +
          "you're editing.",
      ]
    : [];
  const negativePromptNote = anyNegativePrompt
    ? [
        "",
        "For models marked `[supports negativePrompt]`, pass `negativePrompt` to " +
          "describe what you don't want in the image (e.g. \"low quality, blurry, " +
          'extra fingers"). Use sparingly — the positive prompt is the main lever.',
      ]
    : [];
  return [
    "Generate an image from a text description. The image is returned to the user.",
    "",
    "Choose the model based on the task:",
    ...lines,
    ...referenceImageNote,
    ...negativePromptNote,
    "",
    "Write a detailed prompt — describe subject, style, composition, colors, and mood. " +
      "The prompt is the main lever for image quality.",
  ].join("\n");
}

/**
 * Output shape both adapters produce — matches the AI SDK's `image` field
 * on `generateImage` so the upload path stays uniform. The venice adapter
 * conforms directly; the AI SDK path is unwrapped through `generateViaAiSdk`.
 */
interface ImageBytes {
  uint8Array: Uint8Array;
  mediaType: string;
}

/**
 * Carries the bytes plus the AI SDK's `providerMetadata` so the
 * moderation hook can read provider-specific failure signals (fal's
 * per-image NSFW flag). Venice surfaces content-policy outcomes via response headers,
 * handled inside its adapter and surfaced as a thrown
 * `ImageGenerationFailedError` — it returns `providerMetadata: undefined` here.
 */
interface ImageGenerationResult {
  image: ImageBytes;
  providerMetadata: Awaited<ReturnType<typeof generateImage>>["providerMetadata"] | undefined;
}

/**
 * Model-id prefixes whose `/images/generations` response is base64 with no
 * `url` mode to opt out of, and which reject `response_format` outright —
 * OpenAI's gpt-image line answers `HTTP 400 unknown_parameter: "Unknown
 * parameter: 'response_format'."`. Naming the field there can only break
 * the call.
 *
 * Matched against the model id's last `/`-delimited segment, so
 * gateway-prefixed ids (`openai/gpt-image-1`) resolve the same as bare
 * ones. A future family that also rejects the field is one more entry.
 */
const NATIVE_BASE64_IMAGE_MODEL_PREFIXES: readonly string[] = ["gpt-image-"];

/**
 * The `response_format` an openai-compatible `/images/generations` request
 * for `modelString` should carry, or `undefined` when the model rejects the
 * field.
 *
 * `@ai-sdk/openai-compatible` parses the response with a schema that
 * requires `data[].b64_json` but leaves `response_format` out of the
 * request body, so the format is the caller's call — and it is a per-model
 * one. The dall-e line defaults to `url`: omitting the field there means
 * the provider generates (and bills for) an image the adapter then rejects
 * as a non-retryable `Invalid JSON response`. The families in
 * `NATIVE_BASE64_IMAGE_MODEL_PREFIXES` answer in base64 either way and 400
 * on the parameter, so they get it omitted.
 */
export function openAiCompatibleResponseFormat(modelString: string): "b64_json" | undefined {
  const segment = modelString.slice(modelString.lastIndexOf("/") + 1).toLowerCase();
  const nativeBase64 = NATIVE_BASE64_IMAGE_MODEL_PREFIXES.some((prefix) =>
    segment.startsWith(prefix),
  );
  return nativeBase64 ? undefined : "b64_json";
}

/**
 * Extra request-body fields for this call in the AI SDK's
 * `providerOptions` shape, or `undefined` when the call needs none.
 *
 * Body-field routing differs by provider shape:
 * - `fal` — `providerOptions.fal.*`, folded into the request body by
 *   `@ai-sdk/fal`. Only `negative_prompt` today.
 * - `oai` — `providerOptions[openAiCompatibleOptionsKey(row.name)]`, folded
 *   into the `/images/generations` body verbatim by
 *   `@ai-sdk/openai-compatible` ("additional provider-specific options are
 *   passed through to the provider API unchanged"). Carries
 *   `response_format` for the models that accept it (see
 *   `openAiCompatibleResponseFormat`) plus `negative_prompt` when the model
 *   advertises the capability. Canonical OpenAI rejects `negative_prompt`
 *   with HTTP 400; servers that accept extra body fields (Together,
 *   Replicate's shim, custom) forward the value. The capability flag is the
 *   operator's declaration of "my chosen server takes this".
 *
 * Venice is absent by construction — it forwards through its native
 * adapter, not the AI SDK.
 */
function imageProviderOptions(args: {
  provider: Extract<ImageProvider, { kind: "fal" | "oai" }>;
  row: ImageModelWithProvider;
  negativePrompt?: string;
}): Record<string, Record<string, string>> | undefined {
  if (args.provider.kind === "fal") {
    return args.negativePrompt === undefined
      ? undefined
      : { fal: { negative_prompt: args.negativePrompt } };
  }
  const responseFormat = openAiCompatibleResponseFormat(args.row.modelString);
  const body = {
    ...(responseFormat !== undefined && { response_format: responseFormat }),
    ...(args.negativePrompt !== undefined && { negative_prompt: args.negativePrompt }),
  };
  if (Object.keys(body).length === 0) return undefined;
  return { [openAiCompatibleOptionsKey(args.provider.row.name)]: body };
}

/**
 * Run the AI-SDK-backed providers (fal, openai_compatible). Pulled out of
 * the handler body so the per-provider request assembly stays declarative
 * and the surrounding control flow reads as a switch over `provider.kind`.
 *
 * Extra request-body fields ride the SDK's generic `providerOptions` knob —
 * see `imageProviderOptions` for the per-provider routing.
 */
async function generateViaAiSdk(args: {
  provider: Extract<ImageProvider, { kind: "fal" | "oai" }>;
  row: ImageModelWithProvider;
  prompt: string;
  referenceImageBytes?: Buffer;
  aspectRatio?: string;
  seed?: number;
  negativePrompt?: string;
  signal?: AbortSignal;
}): Promise<Result<ImageGenerationResult, ImageFailure>> {
  // Returns both the bytes and providerMetadata so the moderation hook
  // upstream can read fal's per-image NSFW signal without re-routing
  // through a second call.
  const imageModel =
    args.provider.kind === "fal"
      ? args.provider.provider.image(args.row.modelString)
      : args.provider.provider.imageModel(args.row.modelString);

  // The AI SDK's `prompt` field accepts either `string` (text-only) or
  // `{ text, images }` (image input). The latter is a fal-provider
  // extension at runtime — the SDK's public type only declares `string`,
  // so we type the value precisely here and cast only at the
  // `generateImage` call site.
  type GeneratePromptArg = string | { text: string; images: Buffer[] };
  const promptArg: GeneratePromptArg = args.referenceImageBytes
    ? { text: args.prompt, images: [args.referenceImageBytes] }
    : args.prompt;

  const providerOptions = imageProviderOptions({
    provider: args.provider,
    row: args.row,
    ...(args.negativePrompt !== undefined && { negativePrompt: args.negativePrompt }),
  });

  try {
    const { image, providerMetadata } = await generateImage({
      model: imageModel,
      // `prompt` accepts the object shape at runtime for fal but the
      // public `generateImage` signature only declares `string`
      // (provider-specific extension surfaced via fal's `prompt.images`
      // — see vercel/ai #11573 thread on ai-sdk-providers/fal docs).
      // biome-ignore lint/plugin/no-unsafe-cast: AI SDK declares prompt: string; fal accepts { text, images } at runtime per vercel/ai#11573.
      prompt: promptArg as unknown as string,
      ...(args.aspectRatio !== undefined && {
        // AI SDK types aspectRatio as `${number}:${number}`. Our Zod
        // enum validated the value against the same shape; the cast
        // bridges the literal-template typing.
        aspectRatio: args.aspectRatio as `${number}:${number}`,
      }),
      ...(args.seed !== undefined && { seed: args.seed }),
      ...(providerOptions !== undefined && { providerOptions }),
      ...(args.signal !== undefined && { abortSignal: args.signal }),
    });
    return ok({ image, providerMetadata });
  } catch (e) {
    // Structured 4xx classification. `isRetryable: false` on 4xx
    // (except 429) means re-trying burns budget without helping —
    // return it as a typed failure, which ends `withRetry` and formats
    // uniformly with the venice / moderation paths. Moderation-shaped 4xx
    // bodies (gpt-image-1's `content_policy_violation`, OpenAI's
    // safety-system text) are tagged `kind: "moderation_blocked"`
    // so the LLM sees the same shape it would from venice or fal.
    if (APICallError.isInstance(e) && e.isRetryable === false) {
      // The SDK error also holds the prompt and the provider's reply.
      logger.warn(
        {
          err: loggableError(e),
          providerCode: providerErrorCode(e),
          provider: args.provider.kind,
        },
        "image provider rejected the request",
      );
      return err({
        kind: looksLikeModerationBlock(e) ? "moderation_blocked" : "provider_error",
        provider: args.provider.kind,
        reason: e.message,
        ...(e.statusCode !== undefined && { httpStatus: e.statusCode }),
      });
    }
    throw e;
  }
}

/**
 * Heuristic match for "the provider rejected this prompt as unsafe."
 * OpenAI's gpt-image-* family returns HTTP 400 with the substring
 * `content_policy_violation` in the JSON body; older DALL·E returned
 * a `"safety system"` phrase. fal and Venice signal moderation through
 * other channels (fal's `providerMetadata`, Venice's response
 * headers), not via `APICallError`, so this check only matters on the
 * openai-compatible path — but the substring set is conservative
 * enough that it stays safe for any future provider that mirrors
 * OpenAI's body shape.
 */
function looksLikeModerationBlock(err: APICallError): boolean {
  const body = err.responseBody;
  if (typeof body !== "string") return false;
  return body.includes("content_policy_violation") || body.includes("safety system");
}

/**
 * Single-format point for both failure paths (generation, post-generation
 * via `detectImageFailure`). Logs the failure's kind and status for operator
 * filtering and rejects the call with its reason, which can quote the provider.
 */
function surfaceFailure(
  failure: ImageFailure,
  row: ImageModelWithProvider,
  slug: string,
): Result<never, ToolRejection> {
  logger.warn(
    {
      kind: failure.kind,
      provider: failure.provider,
      rowName: row.name,
      providerId: row.providerId,
      slug,
      httpStatus: failure.httpStatus,
    },
    "image generation failed",
  );
  return reject(failure.reason);
}

/** Why a reference image's bytes were refused, as the rest of a sentence naming its path. */
function referenceRefusal(failure: ProbeFailure): string {
  return match(failure)
    .with("undecodable", () => "isn't a JPEG, PNG, WebP or GIF image")
    .with("too_large", () => "is over 100 megapixels")
    .exhaustive();
}

/** Why a reference image's path gave no bytes, as the end of a sentence naming it. */
function unreadableReference(error: ConversationImageError): string {
  return match(error)
    .with(
      { kind: "not_in_conversation" },
      () =>
        "no image of this conversation is at that path. Pass the path from an " +
        "`Image <n>: <path>` label or of an image you generated here.",
    )
    .with({ kind: "missing" }, () => "the image is no longer stored.")
    .with({ kind: "undecryptable" }, () => "the stored image can't be decrypted.")
    .exhaustive();
}

/**
 * Build the `generate_image` tool from the loaded image catalog.
 *
 * Inputs are loaded at bootstrap and reused across every turn — same
 * caching posture as `LlmProviderResolver`. Hot-reload is a deferred p3.
 *
 * Returns `[]` (no tool registered) when `models.length === 0`. Cleaner
 * than registering a tool that always errors — the LLM simply doesn't
 * see `generate_image` in its tool list.
 */
export function createImageTools(deps: {
  models: ReadonlyArray<ImageModelWithProvider>;
  providers: ReadonlyMap<string, ImageProvider>;
  /** Where a generated image is written. */
  attachments: Pick<AttachmentStore, "upload" | "put">;
  /** Reads a reference image, confined to the calling conversation's own. */
  readImage: ReadConversationImage;
  /**
   * Override the post-generation moderation/failure detector. Defaults to
   * the real `detectImageFailure`. Tests that exercise the happy path with
   * tiny stub fixtures pass `() => ({ ok: true })` so the size canary
   * doesn't trip on bytes that would never appear in production.
   */
  detectImageFailure?: typeof detectImageFailure;
}): ToolSpec[] {
  if (deps.models.length === 0) return [];
  const moderate = deps.detectImageFailure ?? detectImageFailure;

  // Build a slash-free identifier per model for the LLM-facing enum (see
  // `imageModelSlug` for why). The map from slug back to the canonical row
  // is what the handler consults; row.name retains the original AI SDK
  // path for downstream calls. Single pass — collision check is a stateful
  // scan over previously-seen slugs, and the slug also feeds the enum
  // array.
  const modelBySlug = new Map<string, ImageModelWithProvider>();
  const modelSlugs: string[] = [];
  for (const m of deps.models) {
    const slug = imageModelSlug(m.name);
    const existing = modelBySlug.get(slug);
    if (existing) {
      throw new Error(
        `Image model name collision after slug normalisation: "${slug}" maps to ` +
          `both "${existing.name}" and "${m.name}". Disambiguate the names so ` +
          `each model has a unique last path segment.`,
      );
    }
    modelBySlug.set(slug, m);
    modelSlugs.push(slug);
  }

  // Union, not intersection — a fixed-size model would otherwise collapse
  // every other model's options. Per-model narrowing happens in the
  // handler so the LLM gets a contextual error when it picks an
  // unsupported ratio.
  const ratioUnion = new Set<string>();
  for (const m of deps.models) {
    for (const r of m.capabilities.aspectRatios ?? []) ratioUnion.add(r);
  }

  // Zod's `z.enum` requires a non-empty literal tuple; build it once.
  const modelEnum = z.enum(modelSlugs as [string, ...string[]]);
  const aspectRatioField =
    ratioUnion.size > 0
      ? z.enum([...ratioUnion] as [string, ...string[]]).optional()
      : z.never().optional();

  const anyImageInput = deps.models.some((m) => m.capabilities.imageInput !== undefined);
  const anyNegativePrompt = deps.models.some((m) => m.capabilities.negativePrompt === true);

  return [
    defineTool({
      name: "generate_image",
      description: buildToolDescription(deps.models, anyImageInput, anyNegativePrompt),
      // Retry safe: a second generation re-bills and leaves a stray object, never a second effect the model sees.
      retry: "safe",
      requires: "any_turn",
      parallelSafe: true,
      // Each call is paid and multi-second; legitimate multi-attempt is rare.
      invocationBudget: 2,
      schema: z.object({
        prompt: z.string().min(1).describe("Detailed image description"),
        model: modelEnum
          // biome-ignore lint/style/noNonNullAssertion: length>0 guarded above
          .default(modelSlugs[0]!)
          .describe("Model — choose based on task (see tool description)"),
        aspectRatio: aspectRatioField.describe("Aspect ratio (if model supports it)"),
        seed: z.number().int().optional().describe("Seed (if model honors it)"),
        referenceImage: z
          .string()
          .optional()
          .describe(
            "AttachmentStore path of an image to edit: for a user's image, the path in " +
              "the `Image <n>: <path> (<name>)` label before it. Only valid for models " +
              "marked `[needs reference image]` or `[optional reference image]`.",
          ),
        negativePrompt: z
          .string()
          .max(2000)
          .optional()
          .describe(
            "Free-form description of what to avoid in the image. Only forwarded " +
              "for models marked `[supports negativePrompt]`; silently dropped " +
              "for models that don't accept one.",
          ),
      }),
      handler: async (input, _service, ctx) => {
        const signal = ctx?.signal;
        const row = modelBySlug.get(input.model);
        if (!row) return reject(`unknown model ${input.model}`);
        const provider = deps.providers.get(row.providerId);
        if (!provider) {
          // Should never happen — the bootstrap loop populates `providers`
          // from the same DB rows we used to build `models`. If it does,
          // something has gone badly wrong; reject rather than crash the
          // turn. Log the canonical row name (not the slug)
          // since this branch only fires on operator-facing misconfiguration.
          logger.error(
            { rowName: row.name, providerId: row.providerId, slug: input.model },
            "generate_image: model row references a provider not present in the image-providers map",
          );
          return reject(`model ${input.model} references unknown provider`);
        }

        // Treat absent and [] identically — both mean "model accepts no
        // aspectRatio". Both reject with an error the LLM can recover from
        // (re-pick a ratio or pick a different model), not silent drop.
        const supportedRatios = row.capabilities.aspectRatios ?? [];
        if (input.aspectRatio && !supportedRatios.includes(input.aspectRatio)) {
          const hint =
            supportedRatios.length > 0
              ? `Supported: ${supportedRatios.join(", ")}.`
              : "This model does not accept a custom aspect ratio.";
          return reject(
            `model ${input.model} does not support aspect ratio ${input.aspectRatio}. ${hint}`,
          );
        }

        // Reference-image gating. Three recoverable rejections the LLM can
        // act on: (a) required-but-missing → re-call with the path;
        // (b) supplied-but-unsupported by this model → pick a different
        // model or drop the field; (c) supplied to a non-fal provider →
        // pick a fal model (the only validated path today). A path that
        // isn't an image of this conversation rejects too, and so do bytes
        // the image loader allowlist doesn't read.
        const imageInputCap = row.capabilities.imageInput;
        if (imageInputCap === "required" && !input.referenceImage) {
          return reject(
            `model ${input.model} is an image-editing model and requires ` +
              "`referenceImage` — pass the AttachmentStore path of the image you want to edit.",
          );
        }
        if (input.referenceImage && imageInputCap === undefined) {
          return reject(
            `model ${input.model} does not accept a reference image. Drop \`referenceImage\` or pick a model marked \`[needs reference image]\` or \`[optional reference image]\`.`,
          );
        }
        if (input.referenceImage && provider.kind !== "fal") {
          return reject(
            `reference images are only supported by fal providers (got ${provider.kind}). Pick a fal-backed model marked \`[needs reference image]\`.`,
          );
        }
        let referenceImageBytes: Buffer | undefined;
        if (input.referenceImage) {
          let read: Awaited<ReturnType<ReadConversationImage>>;
          try {
            read =
              ctx === undefined
                ? err({ kind: "not_in_conversation" })
                : await deps.readImage(
                    { conversationId: ctx.conversationId, path: input.referenceImage },
                    { signal: ctx.signal },
                  );
          } catch (e) {
            if (signal?.aborted === true) throw e;
            const reason = e instanceof Error ? e.message : String(e);
            return reject(`couldn't load referenceImage "${input.referenceImage}": ${reason}`);
          }
          if (read.isErr()) {
            return reject(
              `couldn't load referenceImage "${input.referenceImage}": ${unreadableReference(read.error)}`,
            );
          }
          referenceImageBytes = read.value;
          const probe = await probeImage(referenceImageBytes);
          if (probe.isErr()) {
            return reject(
              `referenceImage "${input.referenceImage}" ${referenceRefusal(probe.error)}. ` +
                "Pass the path from an `Image <n>: <path>` label or of an image you generated.",
            );
          }
        }

        const shouldForwardAspect =
          input.aspectRatio !== undefined && supportedRatios.includes(input.aspectRatio);
        const shouldForwardSeed = input.seed !== undefined && row.capabilities.seed === true;
        // Per-call negative prompt is gated by the model's declared
        // capability — capability-absent models would either silently
        // ignore it (fal) or strict-reject the call (Venice's OpenAI-compat
        // path). Dropping at the boundary keeps the LLM-visible contract
        // honest: ask for the field, it's forwarded; capability false,
        // it's a no-op.
        const shouldForwardNegativePrompt =
          input.negativePrompt !== undefined && row.capabilities.negativePrompt === true;

        const generateResult = await withRetry(
          async (): Promise<Result<ImageGenerationResult, ImageFailure>> => {
            try {
              return await match(provider)
                .with({ kind: P.union("fal", "oai") }, (aiSdkProvider) =>
                  generateViaAiSdk({
                    provider: aiSdkProvider,
                    row,
                    prompt: input.prompt,
                    ...(referenceImageBytes !== undefined && { referenceImageBytes }),
                    ...(shouldForwardAspect &&
                      input.aspectRatio !== undefined && { aspectRatio: input.aspectRatio }),
                    ...(shouldForwardSeed && input.seed !== undefined && { seed: input.seed }),
                    ...(shouldForwardNegativePrompt &&
                      input.negativePrompt !== undefined && {
                        negativePrompt: input.negativePrompt,
                      }),
                    ...(signal !== undefined && { signal }),
                  }),
                )
                .with({ kind: "venice" }, async (veniceProvider) => {
                  const bytes = await veniceProvider.provider.generate({
                    model: row.modelString,
                    prompt: input.prompt,
                    ...(shouldForwardAspect &&
                      input.aspectRatio !== undefined && { aspectRatio: input.aspectRatio }),
                    ...(shouldForwardSeed && input.seed !== undefined && { seed: input.seed }),
                    ...(shouldForwardNegativePrompt &&
                      input.negativePrompt !== undefined && {
                        negativePrompt: input.negativePrompt,
                      }),
                    ...(signal !== undefined && { signal }),
                  });
                  // Venice doesn't expose a providerMetadata surface — its
                  // content-policy signals are response headers handled inside
                  // the adapter (throws `ImageGenerationFailedError`). The
                  // size canary in `detectImageFailure` still applies.
                  return ok({ image: bytes, providerMetadata: undefined });
                })
                .exhaustive();
            } catch (e) {
              // The Venice adapter throws its failures (content-policy
              // headers) as `ImageGenerationFailedError`, which is terminal
              // by construction — it only ever wraps an outcome the provider
              // already classified as non-retryable. Returning it as a value
              // rather than rethrowing does two things: every attempt here is
              // a paid generation, so ending the loop keeps the bill at one;
              // and the structured `failure` survives, which a rethrow would
              // lose — `ImageGenerationFailedError` extends p-retry's
              // `AbortError`, and p-retry answers a thrown `AbortError` by
              // rethrowing its `originalError`, a plain `Error` with no
              // `failure` field. Transport-shaped failures (5xx, socket
              // resets) propagate as their own error types and keep the full
              // retry budget.
              if (e instanceof ImageGenerationFailedError) return err(e.failure);
              throw e;
            }
          },
          {
            retries: 2,
            context: `image.generate.${row.name}`,
            ...(signal !== undefined && { signal }),
          },
        );

        if (generateResult.isErr()) {
          return surfaceFailure(generateResult.error, row, input.model);
        }
        const { image, providerMetadata } = generateResult.value;

        const detection = moderate({
          image,
          providerMetadata,
          providerKind: provider.kind,
        });
        if (!detection.ok) {
          return surfaceFailure(detection.failure, row, input.model);
        }

        const buffer = Buffer.from(image.uint8Array);
        const path = await writeGeneratedObject(deps.attachments, buffer, image.mediaType, ctx);
        return ok(JSON.stringify({ path, mediaType: image.mediaType, model: row.name }));
      },
    }),
  ];
}
