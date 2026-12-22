import { causeChain } from "../util/loggable-error.js";

/** The error types and codes the Anthropic and OpenAI APIs document. */
const PROVIDER_ERROR_CODES: ReadonlySet<unknown> = new Set([
  // Anthropic's `error.type`.
  "api_error",
  "authentication_error",
  "billing_error",
  "conflict_error",
  "invalid_request_error",
  "not_found_error",
  "overloaded_error",
  "permission_error",
  "rate_limit_error",
  "request_too_large",
  "timeout_error",
  // OpenAI's `error.code` and `error.type`, Azure's among them.
  "billing_hard_limit_reached",
  "content_filter",
  "content_policy_violation",
  "context_length_exceeded",
  "insufficient_quota",
  "invalid_api_key",
  "invalid_value",
  "model_not_found",
  "moderation_blocked",
  "rate_limit_exceeded",
  "requests",
  "responsible_ai_policy_violation",
  "server_error",
  "server_is_overloaded",
  "tokens",
  "unsupported_parameter",
  "unsupported_value",
]);

/**
 * The code, or failing that the type, a provider gave `error` or the first
 * error down its chain of causes that has one, when it is a documented one:
 * the field comes from the response, so any other value could be text. An
 * error event in a stream has no HTTP status, and only this names its cause.
 * The provider SDKs put both on the error; the AI SDK, under `data.error`.
 * Total: undefined for an error whose accessors throw.
 */
export function providerErrorCode(error: unknown): string | undefined {
  try {
    return causeChain(error)
      .flatMap((link) => {
        const body = fieldOf(fieldOf(link, "data"), "error");
        return [
          fieldOf(link, "code"),
          fieldOf(body, "code"),
          fieldOf(link, "type"),
          fieldOf(body, "type"),
        ];
      })
      .find(isProviderErrorCode);
  } catch {
    return undefined;
  }
}

function isProviderErrorCode(value: unknown): value is string {
  return typeof value === "string" && PROVIDER_ERROR_CODES.has(value);
}

function fieldOf(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}
