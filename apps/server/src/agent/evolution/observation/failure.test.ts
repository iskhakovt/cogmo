import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  MissingToolCallError,
  OutputCutOffError,
  ProviderProtocolError,
  ToolArgsCutOffError,
} from "../../../llm/errors.js";
import { AllProvidersFailedError, RefusalError } from "../../../llm/fallback.js";
import {
  classifyTurnFailure,
  ExtractionUnavailableError,
  isTerminalTurnFailure,
  RetainUnavailableError,
} from "./failure.js";
import { isUnavailable } from "./unavailable.js";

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
  ])("counts %s against the turn", (_label, err, kind) => {
    expect(classifyTurnFailure(err)).toMatchObject({ kind });
  });

  it.each([
    ["an outage", httpError(503, "unavailable")],
    ["a rate limit", httpError(429, "slow down")],
    ["an expired key", httpError(401, "unauthorized")],
    ["a forbidden key", httpError(403, "forbidden")],
    ["a payment failure", httpError(402, "payment required")],
    ["a missing model", httpError(404, "model not found")],
    ["a 400 naming billing", httpError(400, "Your credit balance is too low")],
    [
      "a 400 about a context_management parameter",
      httpError(400, "context_management.edits.0: unknown field"),
    ],
    ["another 4xx", httpError(422, "unprocessable")],
    ["a network failure", new Error("ECONNRESET")],
    ["every provider down", new AllProvidersFailedError([])],
    ["a non-error throw", "boom"],
  ])("leaves %s for the step to retry", (_label, err) => {
    expect(classifyTurnFailure(err)).toBeNull();
  });
});

describe("isUnavailable", () => {
  it.each([
    ["an unavailable extraction", new ExtractionUnavailableError(httpError(503, "overloaded"))],
    ["an unavailable retain", new RetainUnavailableError(new Error("overloaded"))],
  ])("tells %s apart by the name a step's failure keeps, with the cause's message", (_l, err) => {
    expect(isUnavailable({ name: err.name })).toBe(true);
    expect(err.message).toContain("overloaded");
  });

  it("counts anything else", () => {
    expect(isUnavailable(new Error("connection reset"))).toBe(false);
  });
});

describe("isTerminalTurnFailure", () => {
  it("ends a turn at once on a failure every attempt repeats, and counts the rest", () => {
    expect(isTerminalTurnFailure({ kind: "context_overflow", message: "" })).toBe(true);
    expect(isTerminalTurnFailure({ kind: "refusal", message: "" })).toBe(true);
    expect(isTerminalTurnFailure({ kind: "output_cut_off", message: "" })).toBe(true);
    expect(isTerminalTurnFailure({ kind: "parse", message: "" })).toBe(false);
    expect(isTerminalTurnFailure({ kind: "exhausted", message: "" })).toBe(false);
  });
});
