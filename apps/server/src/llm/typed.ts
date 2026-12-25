/**
 * Typed LLM calls — Zod schema → structured output with repair.
 *
 * Converts a Zod schema to responseFormat, calls the provider, parses with
 * a `jsonrepair` pre-pass via {@link parseProviderJson}, validates with Zod,
 * and on Zod failure retries by injecting the validation error as a synthetic
 * user turn.
 *
 * **Repair semantics differ from in-loop Class C repair.** See
 * `design/agent-resilience.md` → "Outside the agent loop":
 *
 * - Budget is per-call (per callsite), not per-turn.
 * - Exhausted retries throw to the caller. There is no degraded-reply
 *   off-ramp — these calls happen in background activities (evolution
 *   drains, etc.) where no user-facing conversation exists in the failure path.
 * - Synthetic feedback turns are fully ephemeral: they live in the local
 *   `messages` array for the duration of the call only, never persisted to
 *   the `messages` table.
 * - No `turnLogger` — these calls run outside the agent loop, so there's no
 *   per-turn structured-log context to thread through.
 */

import { err, ok, type Result } from "neverthrow";
import type { ZodError, ZodType } from "zod";
import { logger } from "../logger.js";
import { loggableError } from "../util/loggable-error.js";
import { extractText } from "./content.js";
import {
  MissingToolCallError,
  OutputCutOffError,
  ProviderProtocolError,
  parseProviderJson,
  SchemaEnforcementError,
} from "./errors.js";
import { RefusalError } from "./fallback.js";
import { toObjectJsonSchema } from "./json-schema.js";
import { lookupLitellm } from "./litellm-data.js";
import type { LlmProvider } from "./provider.js";
import {
  type ChatParams,
  DEFAULT_MAX_TOKENS,
  type LlmResponse,
  type Message,
  type StopReason,
  type Usage,
} from "./types.js";
import { sumUsage, ZERO_USAGE } from "./usage.js";

/**
 * Repair behavior for typed LLM calls.
 *
 * Each option has a default that matches the evolution-callsite policy
 * (jsonrepair on; one Zod-failure feedback retry). Pass an empty object
 * (`repair: {}`) to opt every default in; pass overrides to tune.
 */
export interface ChatTypedRepair {
  /**
   * Apply `jsonrepair` as a pre-pass when `JSON.parse` fails. Implemented via
   * {@link parseProviderJson} so the behavior matches the in-loop tool-arg
   * parse path: trailing commas, unclosed strings within reason, missing
   * quotes are recovered without consuming a retry. If `jsonrepair` also
   * fails, a {@link ProviderProtocolError} propagates to the caller — these
   * out-of-loop callsites have no degrade off-ramp, so the error surfaces as
   * a thrown exception that the calling activity handles.
   *
   * Default: `true`.
   */
  jsonrepair?: boolean;
  /**
   * Number of retries permitted on Zod validation failure, on a
   * {@link MissingToolCallError} or on a {@link SchemaEnforcementError}, from
   * one shared budget. `0` disables
   * retry (one attempt total). Has no effect when {@link onZodFailure} is
   * `"throw"`.
   *
   * Default: `1`.
   */
  maxRetries?: number;
  /**
   * What to do when Zod validation fails on a parsed response.
   *
   * - `"feedback"`: append the bad assistant turn + a user turn carrying the
   *   validation error, re-call the model with the same schema, count one
   *   retry against {@link maxRetries}.
   * - `"throw"`: surface the Zod error immediately, no retry. A
   *   {@link MissingToolCallError} or {@link SchemaEnforcementError} surfaces
   *   the same way.
   *
   * Default: `"feedback"`.
   */
  onZodFailure?: "throw" | "feedback";
}

export interface TypedChatParams<T> {
  provider: LlmProvider;
  model: string;
  system: string;
  messages: Message[];
  schema: ZodType<T>;
  name: string;
  maxTokens?: number;
  /**
   * Repair behavior. Pass `repair: {}` to signal "I want the default repair
   * policy" — semantically identical to omitting the field, with grep-ability
   * value for rollout review. `repair: {}` does **not** freeze defaults at
   * today's values: future changes to {@link DEFAULT_REPAIR} (`jsonrepair`,
   * `maxRetries`, `onZodFailure`) still apply to every callsite that passes
   * `repair: {}`. Pass explicit fields to override individual defaults.
   */
  repair?: ChatTypedRepair;
  /** Cancels the call, as `ChatOptions.signal` does each request. */
  signal?: AbortSignal;
}

export interface TypedChatResult<T> {
  data: T;
  usage: Usage;
  model: string;
  retries: number;
}

const DEFAULT_REPAIR: Required<ChatTypedRepair> = {
  jsonrepair: true,
  maxRetries: 1,
  onZodFailure: "feedback",
};

/**
 * Make a typed LLM call with structured output and Zod validation.
 *
 * Uses `responseFormat` to request JSON Schema output from the provider,
 * runs {@link parseProviderJson} (with optional `jsonrepair` pre-pass) on
 * the returned text, validates with the provided Zod schema. On Zod failure
 * with `repair.onZodFailure: "feedback"`, appends the failed response plus
 * a validation-error user turn and re-calls the model up to
 * `repair.maxRetries` times. A {@link MissingToolCallError} spends the same
 * budget on a re-ask: the reply's text, then the adapter's instruction as
 * the user turn. So does a {@link SchemaEnforcementError}, whose reply is
 * discarded: the same request goes out again.
 *
 * {@link ProviderProtocolError} (returned by {@link parseProviderJson} when
 * `jsonrepair` also fails) propagates immediately — no feedback retry, no
 * additional call. The in-loop classifier owns that recovery path for
 * in-loop callsites; for out-of-loop callsites the calling activity
 * handles the throw. A reply that is not the model's whole answer throws
 * the same way before it is parsed: {@link OutputCutOffError} for one cut
 * off by the output cap or the context window, {@link RefusalError} for a
 * refusal. The first cut-off at the output cap is re-requested instead, at
 * twice the cap held to the model's maximum output, spending no feedback
 * retry; the raised cap stays for the rest of the call.
 */
export async function chatTyped<T>(params: TypedChatParams<T>): Promise<TypedChatResult<T>> {
  const { provider, model, system, schema, name } = params;
  const repair: Required<ChatTypedRepair> = { ...DEFAULT_REPAIR, ...params.repair };
  const jsonSchema = toObjectJsonSchema(schema);
  const messages: Message[] = [...params.messages];
  let maxTokens = params.maxTokens;
  let capRaised = false;
  let totalUsage: Readonly<Usage> = ZERO_USAGE;
  let retries = 0;

  const canRetry = () => repair.onZodFailure === "feedback" && retries < repair.maxRetries;

  for (;;) {
    let response: LlmResponse;
    try {
      const request: ChatParams = {
        model,
        system,
        messages,
        responseFormat: { type: "json_schema", name, schema: jsonSchema },
        ...(maxTokens !== undefined && { maxTokens }),
      };
      response = await (params.signal !== undefined
        ? provider.chat(request, { signal: params.signal })
        : provider.chat(request));
    } catch (err) {
      if (err instanceof SchemaEnforcementError) {
        totalUsage = sumUsage(totalUsage, err.usage);
        logger.warn(
          { name, model, retries, resend: canRetry() },
          "chatTyped: the provider reported a reply that breaks the schema, discarding it",
        );
        if (!canRetry()) throw err;
        retries++;
        continue;
      }
      if (!(err instanceof MissingToolCallError)) throw err;
      totalUsage = sumUsage(totalUsage, err.usage);
      if (!canRetry()) {
        logger.warn({ name, retries }, "chatTyped: reply made no tool call, no retry budget");
        throw err;
      }
      logger.debug({ name, retry: retries + 1 }, "chatTyped: re-asking for the tool call");
      // Providers reject a blank assistant turn.
      if (err.reply.trim() !== "") messages.push({ role: "assistant", content: err.reply });
      messages.push({ role: "user", content: err.instruction });
      retries++;
      continue;
    }

    totalUsage = sumUsage(totalUsage, response.usage);
    if (response.stopReason === "max_tokens" && !capRaised) {
      const raised = raisedOutputCap(model, maxTokens ?? DEFAULT_MAX_TOKENS);
      if (raised !== undefined) {
        logger.warn(
          { name, model, maxTokens: raised },
          "chatTyped: reply cut off at the output cap, re-requesting with a higher cap",
        );
        maxTokens = raised;
        capRaised = true;
        continue;
      }
    }
    assertWholeAnswer(response.stopReason, name);

    const text = extractText(response.content);

    const parsed = parseStructuredOutput(text, name, repair.jsonrepair);
    if (parsed.isErr()) throw parsed.error;

    const validated = schema.safeParse(parsed.value);
    if (validated.success) {
      return { data: validated.data, usage: totalUsage, model: response.model, retries };
    }
    const issues = loggableIssues(validated.error, jsonSchema);
    if (!canRetry()) {
      logger.warn(
        { name, retries, err: loggableError(validated.error), issues },
        "chatTyped: zod validation failed, no retry budget",
      );
      throw validated.error;
    }

    const errorMessage = validated.error.message;
    logger.debug({ name, retry: retries + 1, issues }, "chatTyped: retrying");

    messages.push(
      { role: "assistant", content: text },
      {
        role: "user",
        content: `Your response didn't match the expected format. Error: ${errorMessage}\n\nPlease try again with the correct format.`,
      },
    );
    retries++;
  }
}

/**
 * What a log line may record of a rejected answer: each issue's code and path.
 * A message or a key can quote the conversation, so a path shows only names the
 * schema declares, wherever it declares them, and any other key as `*`.
 */
function loggableIssues(
  error: ZodError,
  jsonSchema: unknown,
): ReadonlyArray<{ code: string; path: string }> {
  const known = new Set(propertyNames(jsonSchema));
  return error.issues.map(({ code, path }) => ({
    code,
    path: path
      .map((key) => (typeof key === "number" || known.has(String(key)) ? String(key) : "*"))
      .join("."),
  }));
}

/** Every property name a JSON schema declares, at any depth. */
function propertyNames(schema: unknown): ReadonlyArray<string> {
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]: [string, unknown]) => [
    ...(key === "properties" && typeof value === "object" && value !== null
      ? Object.keys(value)
      : []),
    ...propertyNames(value),
  ]);
}

/**
 * Twice `cap`, held to the model's maximum output where the LiteLLM catalog
 * knows it; `undefined` when that leaves no room above `cap`.
 */
function raisedOutputCap(model: string, cap: number): number | undefined {
  const ceiling = lookupLitellm(model)?.maxOutputTokens ?? Number.POSITIVE_INFINITY;
  const raised = Math.min(cap * 2, ceiling);
  return raised > cap ? raised : undefined;
}

/**
 * Refuse a reply that is not the model's whole answer, before `jsonrepair`
 * can close cut-off JSON into a schema-valid value (design/providers.md →
 * Structured output).
 */
function assertWholeAnswer(stopReason: StopReason, name: string): void {
  if (stopReason === "refusal") {
    throw new RefusalError(`chatTyped: the model refused "${name}"`);
  }
  if (stopReason === "max_tokens" || stopReason === "context_overflow") {
    throw new OutputCutOffError(name, stopReason);
  }
}

/**
 * Parse the assistant's structured-output text. With `useJsonrepair: true`,
 * delegates to {@link parseProviderJson} so trailing commas / minor
 * malformations are repaired deterministically. With `useJsonrepair: false`,
 * uses bare `JSON.parse`. Either way an irrecoverable failure is a
 * {@link ProviderProtocolError}.
 */
function parseStructuredOutput(
  text: string,
  name: string,
  useJsonrepair: boolean,
): Result<unknown, ProviderProtocolError> {
  if (useJsonrepair) {
    return parseProviderJson(text, name, "chatTyped structured output");
  }
  try {
    return ok(JSON.parse(text));
  } catch (parseErr) {
    return err(
      new ProviderProtocolError(
        `chatTyped structured output for "${name}" failed JSON.parse: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        parseErr,
      ),
    );
  }
}
