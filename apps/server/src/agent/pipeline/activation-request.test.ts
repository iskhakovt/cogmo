import { describe, expect, it } from "vitest";
import {
  buildPipelineActivationKeyboard,
  parsePipelineActivationTap,
} from "./activation-request.js";

const TAP = {
  definitionId: "019d0000-0000-7000-8000-0000000000aa",
  token: "0123456789abcdef",
};

describe("the Activate button", () => {
  it("round-trips the version and its token within Telegram's 64 bytes", () => {
    const data = buildPipelineActivationKeyboard(TAP).inline_keyboard[0]?.[0]?.callback_data ?? "";
    expect(Buffer.byteLength(data)).toBeLessThanOrEqual(64);
    expect(parsePipelineActivationTap(data)).toEqual(TAP);
  });

  it.each(["", "pipeact:x:0123456789abcdef", `pipeact:${TAP.definitionId}:0123`])(
    "takes no other data: %j",
    (data) => {
      expect(parsePipelineActivationTap(data)).toBeNull();
    },
  );
});
