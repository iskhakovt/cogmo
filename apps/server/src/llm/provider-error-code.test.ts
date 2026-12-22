import OpenAI from "openai";
import { describe, expect, it } from "vitest";
import { providerErrorCode } from "./provider-error-code.js";

describe("providerErrorCode", () => {
  it.each([
    [
      "an OpenAI error's code before its type",
      new OpenAI.APIError(
        429,
        { code: "insufficient_quota", type: "requests" },
        undefined,
        new Headers(),
      ),
      "insufficient_quota",
    ],
    ["a type alone", { type: "overloaded_error" }, "overloaded_error"],
    ["the AI SDK's parsed body", { data: { error: { code: "invalid_value" } } }, "invalid_value"],
    [
      "a documented type beside an unknown code",
      { code: "SENTINEL", type: "server_error" },
      "server_error",
    ],
  ])("reads %s", (_label, error, code) => {
    expect(providerErrorCode(error)).toBe(code);
  });

  it.each([
    ["an undocumented code", { code: "SENTINEL", type: "SENTINEL" }],
    ["an error with none", new Error("SENTINEL")],
    ["a thrown string", "rate_limit_error"],
    ["null", null],
  ])("is undefined for %s", (_label, error) => {
    expect(providerErrorCode(error)).toBeUndefined();
  });
});
