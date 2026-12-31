import { describe, expect, it, vi } from "vitest";
import { buildPipelineActivationKeyboard } from "../../../agent/pipeline/activation-request.js";
import { expectDefined } from "../../../test/assertions.js";
import type { ChannelAction } from "../../types.js";
import { TELEGRAM_MAX_MESSAGE_LENGTH } from "./message-limit.js";
import { postPipelineActivationPreview } from "./pipeline-activation-poster.js";

const ACTION: Extract<ChannelAction, { kind: "post_pipeline_activation" }> = {
  kind: "post_pipeline_activation",
  platformAddress: "42",
  definitionId: "019d0000-0000-7000-8000-0000000000aa",
  token: "0123456789abcdef",
  name: "issue-to-pr",
  version: 2,
  preview: "Pipeline: issue-to-pr\n\n1. gather: Ask.",
};
const KEYBOARD = { reply_markup: buildPipelineActivationKeyboard(ACTION) };

describe("postPipelineActivationPreview", () => {
  it("posts a short preview and the button in one message", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    expect(await postPipelineActivationPreview({ action: ACTION, sendMessage })).toBe("posted");
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
      42,
      `${ACTION.preview}\n\nThis is version 2 of "issue-to-pr". Activate it?`,
      KEYBOARD,
    );
  });

  it("posts all of a long preview, the button under the last message only", async () => {
    const sendMessage = vi.fn().mockResolvedValue(undefined);
    const preview = `1. gather: ${"x".repeat(9_000)}END`;

    await postPipelineActivationPreview({ action: { ...ACTION, preview }, sendMessage });

    const sent = sendMessage.mock.calls;
    expect(sent.map(([, text]) => text).join("")).toContain(preview);
    expect(sent.every(([, text]) => text.length <= TELEGRAM_MAX_MESSAGE_LENGTH)).toBe(true);
    expect(sent.slice(0, -1).every(([, , opts]) => opts === undefined)).toBe(true);
    expect(expectDefined(sent.at(-1), "last")[2]).toEqual(KEYBOARD);
  });

  it("offers no button when a part of the preview wasn't sent", async () => {
    const sendMessage = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("network"));
    const preview = "x".repeat(9_000);
    expect(
      await postPipelineActivationPreview({ action: { ...ACTION, preview }, sendMessage }),
    ).toBe("post_failed");
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });
});
