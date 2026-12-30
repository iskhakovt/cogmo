# Image Generation `[confirmed]`

How cogmo generates images on behalf of the user — provider-agnostic from day 0.

## Problem

The agent needs to generate images (illustrations, diagrams, creative visuals) when the user asks. The image generation landscape has no unified API standard (unlike text LLMs where OpenAI's chat completions became the de facto protocol). Every provider — fal.ai, Replicate, OpenAI, BFL, Stability AI — has a bespoke REST API with different request shapes, response formats, and async patterns. The system needs an abstraction that lets us swap providers without touching the tool or delivery layers.

## Architecture

```
Agent calls generate_image tool
  → tool calls the picked model's provider: generateImage() (Vercel AI SDK)
      for fal and openai_compatible, VeniceImageProvider for venice
  → normalized result returned (base64 + mediaType)
  → tool uploads to AttachmentStore (generated/ prefix, keyed by turn, call and attempt: turn-workflow.md → Generated objects)
  → tool returns text result to LLM (path + metadata)
  → LLM responds with text
  → delivery path (two routes, per adapter type):
      Streaming adapters (Telegram): stream handle receives tool_result
        event, parses path, downloads from AttachmentStore, sendPhoto
        mid-stream
      Batch adapters (non-streaming channels), and media a stream didn't
        send: the deliverToSession activity extracts image paths from the
        turn's tool results, downloads them, and sends them through the
        adapter's deliver
```

Three layers, each independent:

| Layer | Responsibility | Changes when... |
|-|-|-|
| Provider adapter: Vercel AI SDK `generateImage()` + provider package, or a native one (Venice) | Call provider API, return normalized bytes | Switching/adding providers |
| `generate_image` tool | Validate input, call SDK, store result, return text | Changing tool UX (params, description, model catalog) |
| Outbound delivery | Parse tool result, deliver alongside text | Adding channels |

## Why the Vercel AI SDK `[confirmed]`

The AI SDK's `generateImage()` is the industry standard TypeScript abstraction for image generation (12+ providers, single interface). We evaluated it for both image generation and text LLMs.

### Image generation: good fit

Image generation is a simple request/response pattern — send prompt, get bytes back. No streaming, no tool calling, no token counting, no prompt caching. The provider differences are purely request/response shapes — exactly what an abstraction layer is for. The AI SDK eliminates adapter code we'd otherwise write and maintain per provider.

```typescript
import { generateImage } from "ai";
import { fal } from "@ai-sdk/fal";

const { image } = await generateImage({
  model: fal.image("fal-ai/flux/dev"),
  prompt: "A serene mountain landscape",
  aspectRatio: "16:9",
  seed: 42,
  providerOptions: { fal: { numInferenceSteps: 40 } },
});
// image.base64, image.uint8Array, image.mediaType
```

Swap `fal.image(...)` for `openai.image("gpt-image-1")` — zero tool code changes.

### Text LLMs: not yet (two blockers)

We evaluated the AI SDK for replacing our `LlmProvider` interface (`AnthropicProvider` + `OpenAICompatibleProvider`). It covers 8 of 10 requirements — prompt caching via `providerOptions`, extended thinking, streaming with tool accumulation, custom headers, programmatic provider construction. But two gaps block adoption:

**1. `countTokens` — missing.** The AI SDK has no `countTokens` function. PR [#12176](https://github.com/vercel/ai/pull/12176) has been open since January 2026, not merged. Our context management pipeline calls `countTokens` when a request nears a compaction trigger. Without it, we'd keep a parallel raw Anthropic SDK client just for token counting, defeating the abstraction benefit.

**2. Thinking block signatures — bug [#11602](https://github.com/vercel/ai/issues/11602).** During multi-step tool calls, `response.messages` can lose the `providerMetadata` containing Anthropic's cryptographic signatures for thinking blocks. Our agent loop preserves these signatures in conversation history for multi-turn thinking continuity. Partially fixed (PR #11688, #12433) but not fully resolved.

**Additionally:** the AI SDK uses its own content block model (`TextPart`, `ToolCallPart`, `ReasoningPart`) rather than Anthropic's native shape. Our canonical types (`ContentBlock`, `Message`) mirror Anthropic directly — adopting AI SDK types would require a mapping layer or a larger migration of our conversation history format.

**Decision:** Use the AI SDK where it's a clear win (image gen) and keep raw SDKs where we need features it doesn't yet support (text LLMs). Revisit when `countTokens` lands and the signature bug is resolved — the AI SDK would then replace most of the adapter code in `src/llm/`.

## Providers `[confirmed]`

Three provider types. Two go through Vercel AI SDK adapters; one is hand-rolled. The `type` column on `image_providers` is a `pgEnum` — adding a value is always a code change (new adapter branch in `buildImageProvider`) *and* a migration (`ALTER TYPE ... ADD VALUE`), both shipped together. The enum gives `switch(provider.type)` exhaustive checking with no `assertNever`.

| Type | Package | Used for |
|-|-|-|
| `fal` | `@ai-sdk/fal` | fal.ai (seeded by default when `fal_api_key` is configured) |
| `openai_compatible` | `@ai-sdk/openai-compatible` | OpenAI's `/images/generations`, custom inference servers, anything exposing an OpenAI-shaped images endpoint |
| `venice` | hand-rolled (`src/llm/venice.ts`) | Venice.ai's native `/api/v1/image/generate` — supports `safe_mode`, `negative_prompt`, response-header content-policy signals |

The `openai_compatible` adapter calls `provider.imageModel(modelString)` against `${baseURL}/images/generations`. Pin a version of `@ai-sdk/openai-compatible` that exposes `.imageModel()` — verify on upgrade. If a provider's API diverges from the OpenAI shape (bespoke async polling, non-standard size parameter), write a native adapter, as for Venice, instead of mangling it through openai-compatible. The adapter asks for `response_format: b64_json`, except from the `gpt-image-*` models, which always answer in base64 and refuse the field.

### fal.ai (seeded default)

`@ai-sdk/fal`. fal.ai offers the broadest open-source model catalog (Flux, SDXL, Seedream, Ideogram, Qwen — 1000+ models total, with nine curated and seeded by default), reasonable pricing ($0.02–$0.04/image, no subscription), and a simple SDK. `ensureFalImageDefaults` (`src/setup/seed.ts`) seeds them at every `cogmo serve` boot when a `fal_api_key` secret exists. The operator's edits to a seeded row survive; a deleted default comes back at the next boot. An operator's model whose slug collides with a default's fails the boot until one is renamed.

```typescript
import { fal } from "@ai-sdk/fal";

// Model construction — passed to generateImage()
const model = fal.image("fal-ai/flux/dev");
```

**Auth:** API key stored in `secrets` table (encrypted), referenced by `image_providers.secret_id`. Passed at provider construction via `createFal({ apiKey })`. For dev, boot stores the `FAL_API_KEY` env var as the `fal_api_key` secret when there is none.

**Provider-specific params** go through `providerOptions.fal`; cogmo sends one, `negative_prompt`. The rest (steps, guidance scale, output format, safety checker) stay at fal's defaults: the LLM shouldn't tune inference hyperparameters, the prompt is the lever.

### Venice.ai (native adapter) `[confirmed]`

Hand-rolled, not via the AI SDK. Venice exposes an OpenAI-compat path (`/v1/images/generations`) **and** a native path (`/api/v1/image/generate`). The OpenAI-compat path strict-rejects Venice's own bespoke knobs (`safe_mode`, `negative_prompt`) with HTTP 400 (`Unrecognized key(s) in object`) — using it would mean dropping Venice's additional parameters. The native path accepts them and surfaces content-policy outcomes via response headers. `VeniceImageProvider` (`src/llm/venice.ts`) wraps it.

**Provider-level defaults** live in `image_providers.attrs.imageGenerationDefaults` — operator policy, not LLM-controlled. The wizard prompts for `safe_mode` (Venice defaults to `true`); the other defaults are reachable via `cogmo image-provider` / direct SQL for finer control.

| Field | Type | Notes |
|-|-|-|
| `safe_mode` | boolean | Venice default `true` (applies a blur); pass `false` to disable blur. When `false`, an `x-venice-is-blurred: true` response is treated as a failed generation. |
| `cfg_scale` | number 0..20 | Classifier-free guidance strength. Lower = looser, higher = tighter. |
| `hide_watermark` | boolean | Strip the Venice watermark (model-dependent). |
| `style_preset` | string | Venice style preset name (e.g. `"Anime"`). Free-form; the upstream list evolves. |

**Negative prompt** is a per-call field on the `generate_image` tool input gated by `image_models.capabilities.negativePrompt`. Venice forwards it directly as the body's `negative_prompt`; fal forwards via `providerOptions.fal.negative_prompt` at the AI SDK boundary; `openai_compatible` sends it as `negative_prompt` in the request body, for a server that takes it; OpenAI itself refuses the field, so leave the capability off there. Capability-absent models silently drop the field at the tool handler so the LLM contract stays honest: ask for the field, it's forwarded; capability false, it's a no-op.

**Response-header content-policy signals.** Venice emits two boolean headers; the adapter classifies them:

| `x-venice-is-content-violation` | `x-venice-is-blurred` | `safe_mode` (provider default) | Adapter behaviour |
|-|-|-|-|
| `true` | any | any | Throw `ImageGenerationFailedError` (`kind: "moderation_blocked"`). Non-retryable. |
| not `true` | `true` | `true` (or unset → Venice default `true`) | Pass through — operator opted in to blur. |
| not `true` | `true` | explicitly `false` | Throw `ImageGenerationFailedError` (`kind: "blur_unexpected"`). Non-retryable. |
| not `true` | not `true` | any | Pass through — clean response. |

`ImageGenerationFailedError` extends `AbortError` so `withRetry` still treats it as fatal; the `failure` field carries the structured `{ kind, reason, provider, httpStatus? }` the tool handler surfaces uniformly across all detection paths. The model reads `reason`; the log records the other fields, since `reason` can quote the provider.

**Aspect ratio → sizing fields** `[confirmed]`. Venice sizes each model one of two ways, and its models listing (`GET /models?type=image`) says which in `model_spec.constraints`. A model with a non-empty `aspectRatios` list takes the `aspect_ratio` token (the Qwen Image family rejects `width`/`height` with a 400). A model with no listed ratios is sized in pixels: it takes `width`/`height`, each a multiple of its `widthHeightDivisor` (8 for `chroma` and the `lustify-*` line, 16 for `venice-sd35`) and at most 1280 (the endpoint's `maximum`). Given an `aspectRatio`, the adapter reads the listing and sends whichever the model takes. For a pixel-sized model, `venicePixelSize` keeps the area of Venice's default 1024×1024, reshapes it to the ratio, scales it down until the long side fits 1280, and rounds each side to the nearest multiple of the divisor:

| Ratio | Divisor 8 | Divisor 16 |
|-|-|-|
| `1:1` | 1024×1024 | 1024×1024 |
| `16:9` / `9:16` | 1280×720 / 720×1280 | same |
| `4:3` / `3:4` | 1184×888 / 888×1184 | 1184×880 / 880×1184 |
| `21:9` / `9:21` | 1280×552 / 552×1280 | 1280×544 / 544×1280 |

So a fixed-size Venice model takes ratios like any other: the operator declares them in `capabilities.aspectRatios` (`cogmo image-model add … --ratios` or the wizard), the tool description lists them, and the handler forwards the LLM's pick. Without a declaration the handler still rejects a ratio, as for any model.

The listing is read only for a call that carries a ratio, cached per provider for an hour, and shared by concurrent calls. A model the listing doesn't describe (absent, or an entry that doesn't parse) fails the call before anything is generated, as `ImageGenerationFailedError` (`kind: "provider_error"`) telling the LLM to call again without a ratio: guessing a field could size a pixel model wrong without a sign. A failed read isn't cached and also fails the call without generating: a 4xx other than 429 as `provider_error`, anything else as a plain error the handler's `withRetry` retries. Reading Venice's own description, rather than an operator-declared sizing flag, means the operator can't pick the wrong mode or divisor, and a model Venice re-sizes is picked up within the hour.

**Output format pinning.** Venice supports `webp` / `jpeg` / `png` — the adapter pins `png` for parity with fal so downstream (Telegram `sendPhoto`, AttachmentStore) doesn't change behaviour by provider. If a future provider-or-model wants a different output, lift the format into the catalog / tool surface; today it's a hand-tuned adapter invariant.

### Base URL validation

Two layers, for `openai_compatible` and `venice` providers:

- **DB CHECK** (`chk_image_providers_base_url`) enforces per-value implications: `openai_compatible ↔ NOT NULL`, `venice ↔ NOT NULL`, `fal ↔ NULL`. Atomic; can't be bypassed by ad-hoc psql or a future store implementer who forgets.
- **Store guard** (`createImageProvider`) adds URL hygiene the CHECK can't express: must be `https://`, no trailing slash, parseable as a URL. A violation returns `invalid_provider_config` with a reason the wizard and CLI show.

## Tool Definition `[confirmed]`

The catalog is loaded **live** from `image_models WHERE user_selectable = true`, joined with their `image_providers`. The `ImageToolsLoader` (`src/agent/image-tools-loader.ts`) re-queries when a turn's inputs are frozen, which fixes the tool the model sees for that turn, and again in each `toolCall` activity, for the handler. It rebuilds the Zod enum + tool description from the current rows — so wizard / CLI CRUD takes effect on the next message, not the next process restart, and a model deleted mid-turn is gone for that turn's later calls. Provider adapter instances (`buildImageProvider` output) are cached inside the loader by row id and a fingerprint of the row, so each SDK client is decrypted + constructed once per process until its row changes; only the catalog rows themselves are re-read each time (two cheap selects on small tables). Voice reloads the same way ([voice.md](voice.md#hot-reload-confirmed)); `LlmProviderResolver` doesn't yet (`todo.md`).

The model picks by slug, the last path segment of a model's `name`.

**Retry semantics:** `generateImage` is wrapped in `withRetry({ retries: 2 })`. A provider error the SDK marks not retryable (`APICallError.isRetryable === false`: 400, 401, 403, 422) ends the retries as an `ImageFailure` value. 429 (rate limit) and 5xx fall through to the default exponential-backoff retry. This mirrors `web-tools.ts` for transport-level external API calls.

**Closure injection** (like `createWebTools`), not through `Service`. Image generation is a shared capability, not per-user scoped. The loader caches provider adapters, not the catalog.

**Single image per call.** The tool generates one image. For several images, the LLM calls it several times, and calls in one batch run in parallel. Its `invocationBudget` is 2, since every call is paid: a batch past the turn's second isn't run, and the model is told to stop. No `n` exposed in the tool schema.

**Tool exposes a small surface.** `prompt`, `model`, `aspectRatio`, `seed`, `referenceImage` and `negativePrompt`. Inference parameters (steps, guidance scale) are intentionally omitted — the LLM shouldn't tune inference hyperparameters. If the user asks for specific tuning, the prompt description is the right lever.

**Per-model capability narrowing.** The Zod `aspectRatio` enum is the union of `capabilities.aspectRatios` across all user-selectable models. The handler narrows per the picked model and rejects the call with a message the LLM can act on (re-pick a ratio or a different model) — not an exception. `seed` similarly: handler drops it for models whose `capabilities.seed` is false/absent. The LLM sees per-model support inline in the tool description.

**Reference image (image-to-image / kontext).** Models that accept an existing image — fal/flux-kontext, future fal-2/edit variants — declare `capabilities.imageInput = "required" | "optional"`. The tool schema exposes a `referenceImage: string` field; the value is an `AttachmentStore` path: for a user's image, the normalized copy's path its label names ([transport/attachments.md](transport/attachments.md#images-confirmed)), or the `generated/…` path in an earlier `generate_image` result. The handler downloads the bytes via `attachments.download(path)` and forwards them through the AI SDK's `prompt: { text, images }` shape — only validated against `kind: "fal"` today (kontext line). For `kind: "oai"` the handler rejects, pointing the LLM at a fal model; a dedicated `openai` provider type would unlock gpt-image-* edit support later (tracked separately in `todo.md`). Three recoverable rejections are surfaced: required-but-missing (LLM re-calls with a path), supplied-but-unsupported (LLM picks a different model or drops the field), supplied-to-non-fal (LLM picks a fal-backed edit model). After the download, `probeImage` checks the header and the image's dimensions without decoding pixels: one of the inbound allowlist's loaders ([transport/attachments.md](transport/attachments.md#security-confirmed)) must recognize the header, and the dimensions it declares must be within the 100-megapixel guard. So a path naming a PDF, a text document or anything else whose header isn't a JPEG, PNG, WebP or GIF one is rejected before the provider sees it. A readable header over corrupt pixel data passes, and the provider refuses it. The check judges content: the handler has no conversation-scoped lookup of an attachment's stored media type, and the encrypted store keeps none in the bucket.

**Storage prefix.** A turn's image is written with `attachments.put` under a key from its turn, call and attempt; a call with no turn, with `attachments.upload` and the `"generated"` prefix, under a random key ([turn-workflow.md → Generated objects](turn-workflow.md#generated-objects)). `upload` requires its `prefix`.

### Failure detection `[confirmed]`

Image providers sometimes return success with a placeholder image — a solid-color, blurred, or otherwise degraded fallback — when the prompt trips a safety filter or the model produces noise. Surfacing that as a normal-looking image is worse than no image: the user receives garbage and the LLM has no signal to react.

All failure surfaces converge on a single `ImageFailure` shape. The error vocabulary (`ImageFailure`, `ImageFailureKind`, `ImageGenerationFailedError`, `ImageProviderKind`) lives in `src/llm/image-failure.ts` alongside the adapters that throw into it; the post-generation `detectImageFailure` inspector + size-canary live in `src/agent/image-failure.ts` and re-export the shared types so the tool handler and tests pull everything from one place.

```ts
interface ImageFailure {
  kind: "moderation_blocked" | "blur_unexpected" | "placeholder_size" | "provider_error";
  reason: string;          // LLM-facing message
  provider: "fal" | "oai" | "venice";
  httpStatus?: number;     // absent when no response refused the request
}
```

`ImageGenerationFailedError(failure)` carries an adapter-thrown failure (Venice). On the AI SDK path the tool handler classifies a non-retryable `APICallError` into an `ImageFailure` value directly, which ends the retry loop without a throw; it logs the error's class and codes there, never its URL or body, which hold the prompt.

Three surfaces produce it:

1. **Post-generation inspection** (`detectImageFailure`) runs against a successful `generateImage` response. Returns `{ ok: false, failure }` when:
   - `providerMetadata.fal.images[i].nsfw === true` for any returned image (fal's per-image NSFW flag) → `kind: "moderation_blocked"`. Concept names from `providerMetadata.fal.nsfw_concepts` ride in `reason` when available.
   - `image.uint8Array.byteLength < SUSPICIOUS_SIZE_THRESHOLD_BYTES` (2048 today — real photos are 50KB+; placeholder solids compress to a few hundred bytes) → `kind: "placeholder_size"`. Tunable from production data if false positives appear.

2. **Adapter-thrown** failures (`ImageGenerationFailedError extends AbortError`) come from protocols whose signals aren't in the SDK result object:
   - Venice's `x-venice-is-content-violation: true` response header → `kind: "moderation_blocked"`.
   - Venice's `x-venice-is-blurred: true` when `safe_mode` was explicitly `false` → `kind: "blur_unexpected"`.
   - Venice's non-retryable 4xx (other than 429) → `kind: "provider_error"`.

3. **Classified SDK errors** on the AI SDK path (fal, openai-compat): a non-retryable `APICallError` becomes an `ImageFailure` value in `generateViaAiSdk`. A body matching `content_policy_violation` / `safety system` (gpt-image-1) → `kind: "moderation_blocked"`; any other → `kind: "provider_error"`.

All three paths converge in the tool handler's `surfaceFailure(failure, row, slug)` helper: it emits one `logger.warn` carrying `{ kind, provider, rowName, providerId, slug, httpStatus }` for operator filtering, and rejects the call with `reason`, which the LLM reads as `Error: <reason>` on an `is_error` tool_result. The LLM sees one shape regardless of which surface detected the failure, and can rephrase, switch model, or report back to the user. No bytes touch the attachment store on failure; no Telegram delivery is attempted.

**Non-goal: pixel-level analysis.** Generated images aren't decoded to inspect luminance variance or detect a known-stub bitmap, until production traffic shows a real case the cheap signals miss.

**Graceful absence.** If `image_models` has zero `user_selectable` rows, the tool is not registered at all — no "configured but unavailable" middle state. 

## Outbound Image Delivery `[confirmed]`

Images have two delivery paths:

- **Mid-stream, on streaming adapters (Telegram):** the stream handle sends an image when its `tool_result` event arrives.
- **After the reply persists, on any session with a batch `deliver`:** `deliverToSession` sends the images the session's stream didn't, all of them for a non-streaming channel.

Both read the image from the `generate_image` tool result (`parseGeneratedImagePayload`); the second collects a turn's images with the helper below.

### Shared extraction helper

`extractGeneratedImages(messages)` (`src/agent/extract-images.ts`) is a pure function. It maps each `toolUseId` to its tool's name, then reads the results of `generate_image` calls through `parseGeneratedImagePayload`, so another tool that returns `{path, mediaType}` JSON is not mistaken for an image. Error results and malformed payloads are skipped.

**Why convention-based extraction over a side-channel:** Alternatives considered — extending `Service` with an output accumulator, extending `ToolHandler` return type to `{ text, images? }`, adding a new `StreamEvent`. All require interface changes across multiple layers. This is a pure function that reads existing data. Scoped to `generate_image` tool specifically (via the toolUseId→name map) — forward-compatible when other tools produce JSON output.

### Streaming delivery (Telegram — primary path)

The streaming adapter receives `tool_result` events during the loop. When the event is from `generate_image`, the stream handle uses the shared `parseGeneratedImagePayload` helper to parse the output JSON, downloads from AttachmentStore, and calls `sendPhoto` mid-stream — before the LLM's final text even arrives.

`TelegramStreamHandle` (`src/transport/adapters/telegram/stream-handle.ts`) sends each path once per run and chat. The adapter keeps the sent paths in memory for each stream key (the turn's `execution_key`) and chat, and a handle that replaces a failed one shares them. A path is added only after its `sendPhoto` succeeds, so a failed send is logged and tried again when a retried activity pushes the result again; the text stream carries on either way. Once a photo is sent, its tool banner leaves the message.

The set survives a retried activity in the same process, not a restart. **Residual:** a photo sent before a restart can be sent again with the reply ([turn-workflow.md → Per-process state a restart loses](turn-workflow.md#per-process-state-a-restart-loses)).

### Batch delivery (non-streaming channels)

The batch contract is `Adapter.deliver(platformAddress, content, context)` (`src/transport/types.ts`), whose `RenderedMessage` carries the images:

```typescript
interface OutboundImage {
  data: Buffer;
  mediaType: string;
  path: string;
}

interface RenderedMessage {
  text: string;
  parseMode?: "HTML" | "MarkdownV2";
  images?: readonly OutboundImage[];
  documents?: readonly OutboundDocument[];
}
```

After the reply persists, each session the stream didn't cover, or whose adapter has a batch `deliver` and whose stream handle didn't report every generated medium sent, has an `owed` `text` row in `reply_deliveries`, and `deliverToSession` (`src/agent/handle-message/deliver-to-session.ts`) downloads the turn's generated images and documents and sends them with the reply through the session's batch `deliver` ([turn-workflow.md → Streaming and delivery](turn-workflow.md#streaming-and-delivery)). Downloads go through `Promise.allSettled`, so one slow or failed S3 download is logged and skipped and the rest are sent. A session's stream sends its media mid-stream, so each session is sent only the media its stream handle doesn't report sent, and a session the stream covered is sent those without the text. The bytes flow through the activity in memory; it returns only its outcome. See [turn-workflow.md → Streaming and delivery](turn-workflow.md#streaming-and-delivery) → Residuals.

**Direct adapter** writes the reply to its client's feed, naming each image by its `generated/` key; a poll inlines the bytes as base64 `images: { data, mediaType }[]` ([transport/direct-ingress.md → Replies](transport/direct-ingress.md#replies)). Console clients opt into rendering.

**Web UI:** not built (`todo.md`). The chat shows the tool call, not the image.

## Configuration `[confirmed]`

| What | Where | Notes |
|-|-|-|
| Provider credentials | `secrets` table | Encrypted (AES-256-GCM). One row per provider: `image_provider:<name>`, and `fal_api_key` for the built-in fal provider ([infrastructure.md](infrastructure.md#encrypted-db-storage) → Secret names). |
| Provider routing | `image_providers` table | `(name, type, base_url, secret_id, attrs)`. `type` is `pgEnum image_provider_type`. CHECK constraint pins the `base_url` invariant: `openai_compatible ↔ NOT NULL`, `venice ↔ NOT NULL`, `fal ↔ NULL`. `attrs.imageGenerationDefaults` carries provider-level call defaults (`safe_mode`, `cfg_scale`, etc. — see ImageGenerationDefaultsSchema). |
| Model catalog | `image_models` table | `(name, model_string, description, capabilities, user_selectable, provider_id)`. `name` is the operator-facing key (`UNIQUE`), and the model sees its last path segment, the slug, which must be unique too (`image_model_slug_collision`); `model_string` is the API-facing identifier, `description` is read by the LLM at every turn, `capabilities` validated by `ImageModelCapabilitiesSchema` at the store boundary. |
| fal defaults | `ensureFalImageDefaults` (`src/setup/seed.ts`) | Runs at every `cogmo serve` boot ([fal.ai](#falai-seeded-default)). Idempotent (`ON CONFLICT (name) DO NOTHING`). |

### Why two tables instead of one

The same provider serves many models; routing (`type`, `base_url`, `secret_id`) changes for operational reasons (key rotation, base URL move) independently of the catalog. Splitting matches the `llm_providers` / `model_providers` precedent and lets the wizard rotate a key without re-entering every model.

### Why no `model_providers`-style routing table

Image gen has no fallback chain (see [Fallback decision](#decisions)). One model = one provider. The relationship lives directly on `image_models.provider_id` with no position column — adding a "second provider for the same model" is just adding another `image_models` row, with a `name` whose last path segment differs, pointing at the alternate provider.

### Why `name` separate from `model_string`

The identifier the provider API expects is provider-specific (`fal-ai/flux/dev` for fal, `flux-dev` for Venice). The key needs to be (a) globally unique across the operator's catalog, (b) stable across `model_string` changes the provider might make, (c) self-describing in logs. Two columns gives the wizard freedom to pick a clean `name` (e.g. `fal/flux-dev`, `venice/flux-dev-venice`) while `model_string` matches whatever the provider expects.

### Why `capabilities JSONB`, not separate columns

Support for aspect ratios, a seed, a reference image and a negative prompt varies by model, and new providers bring new knobs. A `capabilities` JSONB bag validated by `ImageModelCapabilitiesSchema` absorbs them without migrations.

### Adding a provider via the wizard

The wizard surfaces two distinct entry points:

- **`stepConfigureOptionalTools`** handles fal — a single `fal_api_key` prompt. The boot-time `ensureFalImageDefaults` seed wires the canonical 9-model catalog automatically, so the wizard doesn't ask the operator to pick fal models one by one.
- **`stepConfigureImageProviders`** (`src/setup/wizard/image-providers.ts`) handles `openai_compatible` and `venice` providers — Venice.ai (native API), OpenAI dall-e, custom inference servers. Asks for the provider type first, then prompts for name + base URL + API key (+ `safe_mode` default when type=venice), then loops "add a model? (name, model_string, description, ratios, seed, image-input, negative-prompt)" until the operator declines. Same domain functions back the `cogmo image-provider` / `cogmo image-model` CLI commands — no behaviour drift between wizard and CLI.

Both surfaces are hot-reload-aware: changes take effect on the next message turn, not on process restart.

Deleting an `image_providers` row cascades to its `image_models`. Deleting an `image_models` row removes it from the live tool catalog without affecting historical messages — `messages.content` carries the tool call by `name` only, not by FK.

### Profile integration

Image generation is a tool — profiles control it via `tool_set`. If `generate_image` is in the profile's `toolSet` (or matched by a glob), the agent can generate images. If not, it can't. No new profile column needed.

## Adding more providers

Anything with an OpenAI-shaped `/images/generations` endpoint (OpenAI dall-e, custom inference servers) → wizard flow as `openai_compatible`. Venice.ai → `venice` (its native API ships features the OpenAI-compat path rejects). Anything bespoke (different async pattern, non-standard size parameter) → new `image_provider_type` enum value + adapter branch in `buildImageProvider`, then the same wizard flow.

## Testing `[confirmed]`

Three tiers, same pattern as the rest of the codebase.

| Tier | What | Mock strategy |
|-|-|-|
| **Unit** | `image-tools.ts`, `extract-images.ts`, Telegram stream handle image path | `vi.mock('ai')` returning a fixed fake `{ image: { uint8Array, mediaType } }`. Mock `AttachmentStore`. |
| **Integration** | `handle-message` with a `generate_image` tool_use fixture — orchestrator extracts, downloads, delivers | llmock fixture triggers the tool call; fal HTTP calls intercepted via **fal-mock** (see below) |
| **E2E** | Deferred — integration covers the full pipeline; e2e would duplicate without adding signal | — |

### fal-mock — scoped `fetch` interceptor for fal.ai

llmock (`@copilotkit/aimock`) is LLM-API-specific (Anthropic Messages, OpenAI chat/embeddings) — it doesn't support fal.ai's endpoints or CDN downloads. We add a mock that intercepts fal HTTP traffic specifically, **without patching global `fetch`**.

**Design:** `createFalFetch({ mode, fixturePath })` returns a function with fetch signature. Pass it to `createFal({ fetch })` via `BootstrapOptions.falFetchOverride` in tests. The wrapper handles fal endpoints; everything else delegates to `globalThis.fetch`, so the Anthropic SDK (through llmock), Hindsight and RustFS — all untouched.

**Why not MSW:** MSW patches `globalThis.fetch` process-wide. When we tried it, `onUnhandledRequest: "bypass"` was not transparent for the Anthropic SDK's streaming requests going through llmock — auth headers came back mangled even with a valid key. A library-scoped `fetch` option eliminates this class of interaction. Prefer per-library fetch injection over global patching when the library supports it; MSW is the fallback when it doesn't.

**Layout:**
```
src/test/fal-mock.ts                     # createFalFetch() — record/replay
test/fixtures/fal/
  fal-ai-flux-dev-{hash}.json            # captured fal response (URL rewritten to mock CDN)
  fal-ai-flux-dev-{hash}.jpg             # captured image bytes
test/fixtures/recorded/suites/pipeline/
  anthropic-*.json                       # llmock cassette: the image turn's tool call and reply
```

**Fixture key:** `{model-slug}-{sha256(model:prompt:image_size:seed):12}`. Stable across runs for same input, collision-safe across different inputs. `image_size` is fal's native request field (string preset like `"landscape_16_9"` or `{width, height}` object); we normalize to a stable string before hashing.

**Modes:**
- **Replay (default, CI):** handler loads `{key}.json` from disk, returns it (with pre-rewritten mock CDN URL `https://fal.media-mock.test/{key}.{ext}`). The SDK then fetches that URL, which routes back to the same handler and returns `{key}.{ext}` bytes. Unmatched fal URLs return 503 (strict).
- **Record (local, `RECORD=1 FAL_API_KEY=...`):** handler passes through to real fal, captures response, downloads CDN image bytes, writes both fixtures with URL rewritten, returns rewritten response to the SDK. Replay-ready immediately.

### Record workflow

```
# First time / after prompt changes (credentials live in .env):
pnpm test:record

# Subsequent (CI, normal dev):
pnpm test:integration
```

Commit `test/fixtures/fal/*` and `test/fixtures/recorded/*`. Hindsight's embedding calls (auto-recall) record into `test/fixtures/recorded/hindsight/`.

## Dependencies

| Package | Purpose | Size | Status |
|-|-|-|-|
| `ai` | Vercel AI SDK core (`generateImage`) | ~200KB | Required (runtime dep) |
| `@ai-sdk/fal` | fal.ai provider adapter | ~few KB | Required (runtime dep) |
| `@ai-sdk/openai-compatible` | OpenAI-shaped images endpoint adapter (OpenAI, custom inference servers) | ~few KB | Required (runtime dep). Pin a version that exposes `.imageModel()` — verify on upgrade. |
| (none — hand-rolled) | Venice.ai native adapter | — | Lives at `src/llm/venice.ts`. No external SDK because Venice's native shape (response-header content-policy signals, base64 inline images) doesn't fit a generic adapter. |

The `ai` package also exports `generateText`/`streamText` which we don't use for text LLMs (see rationale above). Tree-shaking eliminates unused code paths at build time.

## Decisions

Each choice is argued in the section it belongs to; these have none of their own.

| Decision | Choice | Rationale |
|-|-|-|
| First provider | fal.ai via `@ai-sdk/fal` | Best breadth for open-source models, good SDK, queue system. |
| No new `StreamEvent` type | Reuse the `tool_result` event | The adapter recognizes `generate_image` and parses its output, with no change to the agent loop or to tool handler signatures. |
| No fallback chain | One model, one provider | A failed call is reported to the LLM, which can pick another model. |
