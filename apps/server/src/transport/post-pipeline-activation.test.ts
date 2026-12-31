import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import { postPipelineActivation } from "./post-pipeline-activation.js";

type Verdict = ChannelActionResult<"post_pipeline_activation">;
const post = (outcome: "posted" | "post_failed"): Verdict => ({
  kind: "performed",
  action: "post_pipeline_activation",
  outcome,
});

const REQUEST = {
  definitionId: "def-1",
  token: "0123456789abcdef",
  name: "issue-to-pr",
  version: 2,
  preview: "Pipeline: issue-to-pr",
};

async function posting(verdicts: Verdict[]) {
  const channelActions = mock<ChannelActions>();
  for (const verdict of verdicts) channelActions.perform.mockResolvedValueOnce(verdict);
  const outcome = await postPipelineActivation(
    {
      runInTx: fakeRunInTx,
      transportStore: mockTransportStore({
        getActiveSessionsForConversation: vi
          .fn()
          .mockResolvedValue(
            verdicts.map((_, i) => ({ channelId: "tg", platformAddress: `${i}` })),
          ),
      }),
      channelActions,
    },
    { conversationId: "conv-1", request: REQUEST },
  );
  return { outcome, channelActions };
}

describe("postPipelineActivation", () => {
  it("posts the preview to each of the conversation's chats", async () => {
    const { outcome, channelActions } = await posting([{ kind: "unsupported" }, post("posted")]);
    expect(outcome).toBe("posted");
    expect(channelActions.perform).toHaveBeenCalledWith("tg", {
      kind: "post_pipeline_activation",
      platformAddress: "1",
      ...REQUEST,
    });
  });

  it.each([
    ["no chat is open", [], "no_channel"],
    ["none can show a button", [{ kind: "unsupported" }], "no_channel"],
    ["a send failed", [post("post_failed"), { kind: "unsupported" }], "post_failed"],
  ] as const)("%s: %s", async (_case, verdicts, expected) => {
    expect((await posting([...verdicts])).outcome).toBe(expected);
  });
});
