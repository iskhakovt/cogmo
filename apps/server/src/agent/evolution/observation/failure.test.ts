import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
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

/** The error the OpenAI SDK makes of a response. */
function apiError(status: number, body: object): Error {
  return OpenAI.APIError.generate(status, body, undefined, new Headers());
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
    ["a request too large", apiError(413, { error: { message: "too large" } }), "rejected"],
    [
      "a content-policy code on a 422",
      apiError(422, { error: { message: "refused", code: "content_policy_violation" } }),
      "rejected",
    ],
    [
      "a 422 without a code",
      apiError(422, { error: "Your prompt violates the content policy" }),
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
      "a workspace's spend limit",
      Anthropic.APIError.generate(
        400,
        {
          type: "error",
          error: {
            type: "invalid_request_error",
            message: "You have reached your specified workspace API usage limits.",
          },
        },
        undefined,
        new Headers(),
      ),
    ],
    [
      "a retired model",
      apiError(400, {
        error: { message: "gone", type: "invalid_request_error", code: "model_decommissioned" },
      }),
    ],
    ["a capacity error sent as 498", apiError(498, { error: { message: "at capacity" } })],
    ["a wrong key sent as 400", apiError(400, { error: "Incorrect API key provided" })],
    [
      "an unknown code on a 422",
      apiError(422, { error: { message: "no", code: "unknown_setting" } }),
    ],
    ["a 422 whose body has no error", apiError(422, { detail: [{ msg: "Field required" }] })],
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
