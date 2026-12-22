import { GrammyError, HttpError } from "grammy";
import { describe, expect, it } from "vitest";
import { loggableSendError } from "./send-error.js";

describe("loggableSendError", () => {
  it("keeps a channel API error's name and numeric code, and none of its payload", () => {
    const refusal = new GrammyError(
      "Call to 'sendMessage' failed!",
      { ok: false, error_code: 429, description: "Too Many Requests: PLANTED-TEXT" },
      "sendMessage",
      { chat_id: 42, text: "PLANTED-TEXT" },
    );

    expect(loggableSendError(refusal)).toEqual({ name: "GrammyError", code: 429 });
  });

  it("keeps only the name of an error with no numeric code", () => {
    const network = new HttpError("PLANTED-TEXT", new Error("PLANTED-TEXT"));
    expect(loggableSendError(network)).toEqual({ name: "HttpError" });
    const textCode = Object.assign(new Error("x"), { error_code: "PLANTED-TEXT" });
    expect(loggableSendError(textCode)).toEqual({ name: "Error" });
  });

  it("keeps a statement error's SQLSTATE", () => {
    const failed = Object.assign(new Error("Failed query: insert\nparams: PLANTED-TEXT"), {
      query: "insert",
      params: ["PLANTED-TEXT"],
      cause: Object.assign(new Error("deadlock"), { code: "40P01" }),
    });
    expect(loggableSendError(failed)).toEqual({ name: "Error", code: "40P01" });
  });

  it("names a thrown value that is no error by its type", () => {
    expect(loggableSendError("PLANTED-TEXT")).toEqual({ name: "string" });
    expect(loggableSendError(null)).toEqual({ name: "object" });
  });
});
