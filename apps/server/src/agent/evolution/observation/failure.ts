/**
 * Which observation failures the turn caused. The provider layer fails by
 * throwing; the Observer converts a throw to a value here, once, and only
 * when the turn caused it, so that only a turn-caused failure is counted on
 * the turn's row (design/observation.md → Which failures count). Anything else
 * thrown by the extraction (the rules read, the prompt build or the provider
 * call: an outage, a rate limit, an expired key, billing, an unknown model,
 * bugs included) is returned as `extraction_unavailable`, and a
 * throw from the memories retain returns `retain_unavailable`: the step
 * retries it, the fire gives up on the phase, and the row stays as it was.
 * Which of a turn step's failures count against the turn is
 * `countsAgainstTurn` (`walk-turns.ts`).
 */

import { match } from "ts-pattern";
import { ZodError } from "zod";
import {
  OutputCutOffError,
  ProviderProtocolError,
  ToolArgsCutOffError,
} from "../../../llm/errors.js";
import { extractStatus, RefusalError } from "../../../llm/fallback.js";
import { providerErrorCode } from "../../../llm/provider-error-code.js";
import type { TurnFailure } from "../../store/index.js";

/**
 * A 400 that says the request outgrew the context window: Anthropic's
 * "prompt is too long" and "exceed context limit", OpenAI's and
 * OpenRouter's "maximum context length" and `context_length_exceeded`.
 */
const CONTEXT_OVERFLOW_MESSAGE =
  /prompt is too long|maximum context length|context_length_exceeded|exceeds? (?:the )?context (?:limit|window)/i;

/** The 4xx statuses that can concern the account, the model or the moment rather than the request. */
const NOT_THE_REQUEST: ReadonlySet<number> = new Set([401, 402, 403, 404, 408, 409, 425, 429]);
/** The documented codes that do concern the request. Any other names the account, the model or the moment. */
const REQUEST_CODES: ReadonlySet<string> = new Set([
  "content_filter",
  "content_policy_violation",
  "context_length_exceeded",
  "invalid_request_error",
  "invalid_value",
  "moderation_blocked",
  "request_too_large",
  "responsible_ai_policy_violation",
]);
/**
 * 400s that name another cause only in their text: Anthropic's for a spent
 * balance, a usage limit and an organization's state or settings, OpenRouter's
 * for an unknown model.
 */
const NOT_THE_REQUEST_MESSAGE =
  /credit balance is too low|reached your specified API usage limits|error_code: (?:cmek|inference_geo|(?:parent_)?organization|workspace)_|is not a valid model ID/i;

/** Whether the provider refused the request itself, for a reason no other rule places. */
function isRejectedRequest(err: Error): boolean {
  const status = extractStatus(err);
  if (status === undefined || status < 400 || status >= 500) return false;
  if (NOT_THE_REQUEST.has(status)) return false;
  const code = providerErrorCode(err);
  if (code !== undefined && !REQUEST_CODES.has(code)) return false;
  return !NOT_THE_REQUEST_MESSAGE.test(err.message);
}

/**
 * The turn-caused failure `err` is, or null when it isn't one and the
 * caller rethrows it. Subclasses match before the classes they extend.
 */
export function classifyTurnFailure(err: unknown): TurnFailure | null {
  if (err instanceof RefusalError) return { kind: "refusal", message: err.message };
  if (err instanceof OutputCutOffError || err instanceof ToolArgsCutOffError) {
    return { kind: "output_cut_off", message: err.message };
  }
  // `MissingToolCallError` extends `ProviderProtocolError`; a `ZodError`
  // reaches here once `chatTyped`'s feedback retry is spent.
  if (err instanceof ProviderProtocolError || err instanceof ZodError) {
    return { kind: "parse", message: err.message };
  }
  if (!(err instanceof Error)) return null;
  if (extractStatus(err) === 400 && CONTEXT_OVERFLOW_MESSAGE.test(err.message)) {
    return { kind: "context_overflow", message: err.message };
  }
  if (isRejectedRequest(err)) return { kind: "rejected", message: err.message };
  return null;
}

/**
 * Whether a failure ends the turn at once. A turn too large for the model, a
 * refusal and a cut-off reply recur on every attempt. The other kinds may not,
 * so they count toward `MAX_TURN_ATTEMPTS`.
 */
export function isTerminalTurnFailure(failure: TurnFailure): boolean {
  return match(failure.kind)
    .with("context_overflow", "refusal", "output_cut_off", () => true)
    .with("parse", "rejected", "exhausted", () => false)
    .exhaustive();
}

/** Counted failures a turn's phase may have before the row is `failed`. */
export const MAX_TURN_ATTEMPTS = 3;
