import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import type { ChannelActionResult, ChannelActions } from "./channel-actions.js";
import { postQuestion, questionReached } from "./post-question.js";

type Verdict = ChannelActionResult<"post_question">;
const post = (outcome: "posted" | "post_failed"): Verdict => ({
  kind: "performed",
  action: "post_question",
  outcome,
});

const QUESTION = { text: "Go?", buttons: [{ label: "Yes", code: "pipe3:x" }] };

describe("postQuestion", () => {
  it("asks in each of the conversation's chats", async () => {
    const channelActions = mock<ChannelActions>();
    channelActions.perform.mockResolvedValueOnce({ kind: "unsupported" });
    channelActions.perform.mockResolvedValueOnce(post("posted"));
    const transportStore = mockTransportStore({
      getActiveSessionsForConversation: vi.fn().mockResolvedValue([
        { channelId: "web", platformAddress: "tab" },
        { channelId: "tg", platformAddress: "1" },
      ]),
    });

    const posts = await postQuestion(
      { runInTx: fakeRunInTx, transportStore, channelActions },
      { conversationId: "conv-1", question: QUESTION, listed: true, ids: {} },
    );

    expect(channelActions.perform).toHaveBeenCalledWith("tg", {
      kind: "post_question",
      platformAddress: "1",
      listedIn: "conv-1",
      question: QUESTION,
    });
    expect(posts).toEqual([
      { channelId: "web", result: { kind: "unsupported" } },
      { channelId: "tg", result: post("posted") },
    ]);
  });
});

describe("questionReached", () => {
  it.each<[string, Verdict[], ReturnType<typeof questionReached>]>([
    ["one chat has it", [{ kind: "unsupported" }, post("posted"), post("post_failed")], "posted"],
    ["no chat is open", [], "no_channel"],
    ["none can show a button", [{ kind: "unsupported" }], "no_channel"],
    ["a send failed", [post("post_failed"), { kind: "unsupported" }], "post_failed"],
  ])("%s", (_case, verdicts, expected) => {
    expect(questionReached(verdicts.map((result) => ({ channelId: "c", result })))).toBe(expected);
  });
});
