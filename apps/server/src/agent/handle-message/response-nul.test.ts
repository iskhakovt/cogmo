import { describe, expect, it } from "vitest";
import type { ChatStreamFrame, LlmResponse } from "../../llm/types.js";
import { expectOk } from "../../test/assertions.js";
import { frameWithoutNul, responseWithoutNul } from "./response-nul.js";

const USAGE = { inputTokens: 1, outputTokens: 1 };

function response(content: LlmResponse["content"], model = "mock-model"): LlmResponse {
  return { content, stopReason: "end_turn", model, usage: USAGE };
}

describe("frameWithoutNul", () => {
  it("replaces a NUL in text and in a tool input's string values", () => {
    expect(expectOk(frameWithoutNul({ type: "text_delta", text: "a\u0000" }))).toEqual({
      type: "text_delta",
      text: "a\uFFFD",
    });
    expect(
      expectOk(
        frameWithoutNul({
          type: "tool_start",
          id: "toolu_0",
          name: "tool_a",
          input: { q: ["x\u0000"] },
        }),
      ),
    ).toEqual({ type: "tool_start", id: "toolu_0", name: "tool_a", input: { q: ["x\uFFFD"] } });
  });

  it.each([
    [{ type: "tool_start", id: "x\u0000", name: "tool_a", input: {} }, "tool_id"],
    [{ type: "tool_start", id: "x", name: "tool\u0000", input: {} }, "tool_name"],
    [{ type: "tool_start", id: "x", name: "tool_a", input: { "k\u0000": 1 } }, "tool_input_key"],
    [{ type: "thinking_delta", thinking: "t\u0000", signature: "s" }, "thinking"],
    [{ type: "thinking_delta", thinking: "t", signature: "s\u0000" }, "thinking"],
    [
      {
        type: "done",
        meta: { stopReason: "end_turn", model: "m\u0000", usage: USAGE },
      },
      "metadata",
    ],
    [
      {
        type: "done",
        meta: {
          stopReason: "end_turn",
          model: "m",
          usage: USAGE,
          inputTransformations: [{ type: "t", reason: "r\u0000", path: "p" }],
        },
      },
      "metadata",
    ],
  ] satisfies [ChatStreamFrame, string][])("refuses a NUL, case %#", (frame, field) => {
    expect(frameWithoutNul(frame)._unsafeUnwrapErr()).toEqual({ kind: "nul_refused", field });
  });

  it("returns a frame with no NUL as the same reference", () => {
    const frame: ChatStreamFrame = {
      type: "tool_start",
      id: "toolu_0",
      name: "tool_a",
      input: { q: "x" },
    };
    expect(expectOk(frameWithoutNul(frame))).toBe(frame);
  });
});

describe("responseWithoutNul", () => {
  it("replaces a NUL in text blocks and a tool input's values, and keeps a clean response", () => {
    const clean = response([{ type: "text", text: "ok" }]);
    expect(expectOk(responseWithoutNul(clean))).toBe(clean);
    expect(
      expectOk(
        responseWithoutNul(
          response([
            { type: "text", text: "a\u0000" },
            { type: "tool_use", id: "toolu_0", name: "tool_a", input: { q: "x\u0000" } },
          ]),
        ),
      ).content,
    ).toEqual([
      { type: "text", text: "a\uFFFD" },
      { type: "tool_use", id: "toolu_0", name: "tool_a", input: { q: "x\uFFFD" } },
    ]);
  });

  it.each([
    [response([{ type: "tool_use", id: "x\u0000", name: "tool_a", input: {} }]), "tool_id"],
    [response([{ type: "thinking", thinking: "t", signature: "s\u0000" }]), "thinking"],
    [response([{ type: "tool_result", toolUseId: "x", content: "c\u0000" }]), "metadata"],
    [response([{ type: "text", text: "ok" }], "m\u0000"), "metadata"],
  ] satisfies [LlmResponse, string][])("refuses a NUL, case %#", (refused, field) => {
    expect(responseWithoutNul(refused)._unsafeUnwrapErr()).toEqual({
      kind: "nul_refused",
      field,
    });
  });
});
