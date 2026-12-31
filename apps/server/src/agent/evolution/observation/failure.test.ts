import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { AnthropicProvider } from "../../../llm/anthropic.js";
import {
  MissingToolCallError,
  OutputCutOffError,
  ProviderProtocolError,
  ToolArgsCutOffError,
} from "../../../llm/errors.js";
import { AllProvidersFailedError, RefusalError } from "../../../llm/fallback.js";
import { OpenAICompatibleProvider } from "../../../llm/openai-compat.js";
import type { LlmProvider } from "../../../llm/provider.js";
import { classifyTurnFailure, isTerminalTurnFailure } from "./failure.js";

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
}

/** What each provider client throws for a response of `status` with `body`, as its SDK reads it. */
function clients(status: number, body: object) {
  const fetch = async () => Response.json(body, { status });
  const thrown = (provider: LlmProvider): Promise<unknown> =>
    provider.chat({ model: "m", system: "", messages: [{ role: "user", content: "hi" }] }).then(
      () => {
        throw new Error("expected the call to fail");
      },
      (error: unknown) => error,
    );
  return {
    openai: () =>
      thrown(
        new OpenAICompatibleProvider("acme", {
          apiKey: "k",
          baseURL: "https://provider.test/v1",
          cacheDialect: "none",
          fetch,
        }),
      ),
    anthropic: () => thrown(new AnthropicProvider("k", "https://provider.test", { fetch })),
  };
}

describe("classifyTurnFailure", () => {
  it.each([
    ["a refusal", new RefusalError("refused"), "refusal"],
    ["a cut-off reply", new OutputCutOffError("x", "max_tokens"), "output_cut_off"],
    [
      "cut-off tool arguments",
      new ToolArgsCutOffError(new ProviderProtocolError("bad", undefined)),
      "output_cut_off",
    ],
    [
      "a reply with no tool call",
      new MissingToolCallError("x", {
        reply: "",
        instruction: "",
        usage: { inputTokens: 1, outputTokens: 1 },
      }),
      "parse",
    ],
    ["an unusable payload", new ProviderProtocolError("bad", undefined), "parse"],
    ["a schema mismatch after repair", new ZodError([]), "parse"],
    [
      "Anthropic's context overflow",
      httpError(400, "prompt is too long: 250000 tokens > 200000 maximum"),
      "context_overflow",
    ],
    [
      "OpenAI's context overflow",
      httpError(400, "This model's maximum context length is 128000 tokens."),
      "context_overflow",
    ],
    [
      "an overflow by code",
      httpError(400, "context_length_exceeded: reduce the length"),
      "context_overflow",
    ],
  ])("counts %s against the turn", (_label, err, kind) => {
    expect(classifyTurnFailure(err)).toMatchObject({ kind });
  });

  it.each([
    ["an outage", httpError(503, "unavailable")],
    ["a rate limit", httpError(429, "slow down")],
    ["a request timeout", httpError(408, "request timeout")],
    ["a request sent too early", httpError(425, "too early")],
    ["an expired key", httpError(401, "unauthorized")],
    ["a forbidden key", httpError(403, "forbidden")],
    ["a payment failure", httpError(402, "payment required")],
    ["a missing model", httpError(404, "model not found")],
    ["a 400 naming billing", httpError(400, "Your credit balance is too low")],
    [
      "a 400 about a context_management parameter",
      httpError(400, "context_management.edits.0: unknown field"),
    ],
    ["a network failure", new Error("ECONNRESET")],
    ["every provider down", new AllProvidersFailedError([])],
    ["a non-error throw", "boom"],
  ])("leaves %s for the step to retry", (_label, err) => {
    expect(classifyTurnFailure(err)).toBeNull();
  });

  it.each([
    [
      "a 422 whose error is plain text",
      clients(422, { error: "Your prompt violates the content policy", x_request_id: "r1" }).openai,
    ],
    [
      "a content-policy code on a 422",
      clients(422, { error: { message: "refused", code: "content_policy_violation" } }).openai,
    ],
    ["OpenAI's 413", clients(413, { error: { message: "too large" } }).openai],
    ["Anthropic's 413", clients(413, { error: { type: "request_too_large" } }).anthropic],
  ])("counts %s, as its client throws it", async (_label, thrown) => {
    expect(classifyTurnFailure(await thrown())).toMatchObject({ kind: "rejected" });
  });

  const VALIDATION = clients(422, { detail: [{ msg: "Field required" }] });
  const CODELESS = clients(422, { error: { message: "refused" } });
  it.each([
    ["OpenAI's 422 for a request that doesn't validate", VALIDATION.openai],
    ["Anthropic's 422 for a request that doesn't validate", VALIDATION.anthropic],
    ["OpenAI's 422 with an error object and no code", CODELESS.openai],
    ["Anthropic's 422 with an error object and no code", CODELESS.anthropic],
    [
      "OpenAI's 422 with an unknown code",
      clients(422, { error: { message: "no", code: "unknown_setting" } }).openai,
    ],
    [
      "Anthropic's 422 with a code",
      clients(422, { error: { message: "quota spent", code: "insufficient_quota" } }).anthropic,
    ],
    [
      "a workspace's spend limit",
      clients(400, {
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "You have reached your specified workspace API usage limits.",
        },
      }).anthropic,
    ],
    [
      "a retired model",
      clients(400, {
        error: { message: "gone", type: "invalid_request_error", code: "model_decommissioned" },
      }).openai,
    ],
    ["a capacity error sent as 498", clients(498, { error: { message: "at capacity" } }).openai],
    ["a wrong key sent as 400", clients(400, { error: "Incorrect API key provided" }).openai],
  ])("leaves %s for the step to retry, as its client throws it", async (_label, thrown) => {
    const error = await thrown();
    expect(error).toHaveProperty("status");
    expect(classifyTurnFailure(error)).toBeNull();
  });
});

describe("isTerminalTurnFailure", () => {
  it("ends a turn at once on a failure every attempt repeats, and counts the rest", () => {
    expect(isTerminalTurnFailure({ kind: "context_overflow", message: "" })).toBe(true);
    expect(isTerminalTurnFailure({ kind: "refusal", message: "" })).toBe(true);
    expect(isTerminalTurnFailure({ kind: "output_cut_off", message: "" })).toBe(true);
    expect(isTerminalTurnFailure({ kind: "parse", message: "" })).toBe(false);
    expect(isTerminalTurnFailure({ kind: "rejected", message: "" })).toBe(false);
    expect(isTerminalTurnFailure({ kind: "exhausted", message: "" })).toBe(false);
  });
});
