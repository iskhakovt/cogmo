/**
 * Live checks of an LLM provider's API key: one `fetch()` of its model list,
 * which costs no tokens and stores nothing.
 */
import { messageOf } from "../util/message-of.js";

export interface KeyValidation {
  valid: boolean;
  error?: string;
}

export interface ProviderEndpoint {
  type: "anthropic" | "openai_compatible";
  /** Required for `openai_compatible`; optional for `anthropic` (SDK default). */
  baseUrl?: string;
  apiKey: string;
}

/** Check a provider's key live, storing nothing. */
export async function validateProviderKey(endpoint: ProviderEndpoint): Promise<KeyValidation> {
  if (endpoint.type === "anthropic") {
    return validateAnthropicKey(endpoint.apiKey, endpoint.baseUrl);
  }
  if (!endpoint.baseUrl) {
    return { valid: false, error: "openai_compatible providers require a base URL" };
  }
  return validateOpenAICompatibleKey(endpoint.apiKey, endpoint.baseUrl);
}

/** Validate an Anthropic API key via GET /v1/models (free, no tokens consumed). */
export async function validateAnthropicKey(
  apiKey: string,
  baseUrl?: string,
): Promise<KeyValidation> {
  const url = `${baseUrl ?? "https://api.anthropic.com"}/v1/models`;
  try {
    const res = await fetch(url, {
      headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    });
    if (res.ok) return { valid: true };
    if (res.status === 401) return { valid: false, error: "Invalid API key" };
    return { valid: false, error: `Unexpected response: ${res.status}` };
  } catch (err) {
    return { valid: false, error: `Connection failed: ${messageOf(err)}` };
  }
}

/** Validate an OpenAI-compatible API key via GET /v1/models. */
export async function validateOpenAICompatibleKey(
  apiKey: string,
  baseUrl: string,
): Promise<KeyValidation> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (res.ok) return { valid: true };
    if (res.status === 401) return { valid: false, error: "Invalid API key" };
    return { valid: false, error: `Unexpected response: ${res.status}` };
  } catch (err) {
    return { valid: false, error: `Connection failed: ${messageOf(err)}` };
  }
}
