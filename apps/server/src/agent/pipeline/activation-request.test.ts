import { describe, expect, it } from "vitest";
import { activationQuestion, parsePipelineActivationTap } from "./activation-request.js";

const TAP = {
  definitionId: "019d0000-0000-7000-8000-0000000000aa",
  token: "0123456789abcdef",
};

const REQUEST = { ...TAP, name: "issue-to-pr", version: 2, preview: "Pipeline: issue-to-pr" };

describe("the Activate button", () => {
  it("stands under the whole preview, whatever its length", () => {
    const preview = `1. gather: ${"x".repeat(9_000)}END`;
    expect(activationQuestion({ ...REQUEST, preview })).toEqual({
      text: `${preview}\n\nThis is version 2 of "issue-to-pr". Activate it?`,
      buttons: [
        { label: "✅ Activate this version", code: `pipeact:${TAP.definitionId}:${TAP.token}` },
      ],
    });
  });

  it("round-trips the version and its token within Telegram's 64 bytes", () => {
    const data = activationQuestion(REQUEST).buttons[0]?.code ?? "";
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
