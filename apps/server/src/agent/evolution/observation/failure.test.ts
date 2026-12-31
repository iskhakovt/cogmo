import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  MissingToolCallError,
  OutputCutOffError,
  ProviderProtocolError,
  ToolArgsCutOffError,
} from "../../../llm/errors.js";
import { AllProvidersFailedError, RefusalError } from "../../../llm/fallback.js";
import { classifyTurnFailure, isTerminalTurnFailure } from "./failure.js";

function httpError(status: number, message: string): Error {
  return Object.assign(new Error(message), { status });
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
    [
      "a 400 about a context_management parameter",
      httpError(400, "context_management.edits.0: unknown field"),
      "rejected",
    ],
    ["a 400 no rule places", httpError(400, "messages.0: invalid content"), "rejected"],
    [
      "a content-policy code on a 422",
      Object.assign(httpError(422, "refused"), { code: "content_policy_violation" }),
      "rejected",
    ],
    ["a request too large", httpError(413, "request too large"), "rejected"],
    [
      "a refusal without a code",
      httpError(422, '{"error":"Your prompt violates the content policy"}'),
      "rejected",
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
      "a 400 naming a spend limit",
      httpError(400, "You have reached your specified API usage limits."),
    ],
    [
      "a 400 with a billing code",
      Object.assign(httpError(400, "refused"), { code: "billing_hard_limit_reached" }),
    ],
    [
      "a 400 with a key's code",
      Object.assign(httpError(400, "bad key"), { code: "invalid_api_key" }),
    ],
    [
      "a 400 for a parameter the model doesn't take",
      Object.assign(httpError(400, "bad parameter"), { code: "unsupported_parameter" }),
    ],
    [
      "a 400 about the organization",
      httpError(400, "This organization is on hold. (error_code: organization_on_hold)"),
    ],
    [
      "a 400 for a missing organization setting",
      httpError(400, "Set a default. (error_code: inference_geo_required)"),
    ],
    [
      "a 400 with a rate limit's code",
      Object.assign(httpError(400, "slow down"), { code: "rate_limit_exceeded" }),
    ],
    ["a 400 for an unknown model", httpError(400, "acme/model is not a valid model ID")],
    ["a conflict", httpError(409, "conflict")],
    ["a redirect", httpError(304, "not modified")],
    ["a network failure", new Error("ECONNRESET")],
    ["every provider down", new AllProvidersFailedError([])],
    ["a non-error throw", "boom"],
  ])("leaves %s for the step to retry", (_label, err) => {
    expect(classifyTurnFailure(err)).toBeNull();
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
