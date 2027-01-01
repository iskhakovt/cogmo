import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import { fakeNoticeStore } from "../test/notice-store.js";
import type { ChannelActions } from "./channel-actions.js";
import { noticeOutcome, postNotice } from "./post-notice.js";

const NOTICE = { kind: "coding_failure", key: "coding-failure:task-1" } as const;

function setup() {
  const agentStore = fakeNoticeStore();
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockResolvedValue({
    kind: "performed",
    action: "post_notice",
    outcome: "posted",
  });
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi
      .fn()
      .mockResolvedValue([{ channelId: "ch-1", platformAddress: "42" }]),
  });
  const post = () =>
    postNotice({ runInTx: fakeRunInTx, agentStore, transportStore, channelActions }, NOTICE, {
      conversationId: "conv-1",
      text: "the text",
      about: null,
      actionFor: (platformAddress) => ({
        kind: "post_notice",
        platformAddress,
        text: "the text",
      }),
      ids: {},
    });
  return { agentStore, transportStore, channelActions, post };
}

const DIED = new Error("the process died");

describe("postNotice", () => {
  it("sends again what died before it was claimed", async () => {
    const { agentStore, channelActions, post } = setup();
    vi.spyOn(agentStore, "insertNotice").mockRejectedValueOnce(DIED);

    await expect(post()).rejects.toThrow(DIED);
    expect(channelActions.perform).not.toHaveBeenCalled();

    expect(await post()).toHaveLength(1);
    expect(agentStore.rows.get(NOTICE.key)).toMatchObject({ status: "sent" });
  });

  it("sends again after its chats couldn't be read", async () => {
    const { agentStore, transportStore, post } = setup();
    vi.mocked(transportStore.getActiveSessionsForConversation).mockRejectedValueOnce(DIED);

    await expect(post()).rejects.toThrow(DIED);

    expect(await post()).toHaveLength(1);
    expect(agentStore.rows.get(NOTICE.key)).toMatchObject({ status: "sent" });
  });

  it("records as lost, and doesn't send again, what died between the claim and the send", async () => {
    const { agentStore, channelActions, post } = setup();
    channelActions.perform.mockRejectedValueOnce(DIED);

    await expect(post()).rejects.toThrow(DIED);

    expect(await post()).toEqual([]);
    expect(channelActions.perform).toHaveBeenCalledTimes(1);
    expect(agentStore.rows.get(NOTICE.key)).toMatchObject({
      status: "failed",
      reason: "outcome_lost",
    });
  });

  it("records as lost, and doesn't send again, what died after the send", async () => {
    const { agentStore, channelActions, post } = setup();
    vi.spyOn(agentStore, "settleNotice").mockRejectedValueOnce(DIED);

    await expect(post()).rejects.toThrow(DIED);

    expect(await post()).toEqual([]);
    expect(channelActions.perform).toHaveBeenCalledTimes(1);
    expect(agentStore.rows.get(NOTICE.key)).toMatchObject({
      status: "failed",
      reason: "outcome_lost",
    });
  });
});

describe("noticeOutcome", () => {
  const performed = (outcome: "posted" | "post_failed" | "post_unknown") =>
    ({ kind: "performed", action: "post_notice", outcome }) as const;

  it.each([
    ["one chat of two has it", [performed("post_failed"), performed("posted")], "sent"],
    ["one chat may have it", [performed("post_failed"), performed("post_unknown")], "post_failed"],
    ["every chat refused it", [performed("post_failed")], "post_failed"],
    ["no channel can post it", [{ kind: "unsupported" } as const], "no_open_chat"],
    ["there is no chat", [], "no_open_chat"],
  ])("when %s", (_case, results, expected) => {
    expect(noticeOutcome(results)).toEqual(
      expected === "sent" ? { status: "sent" } : { status: "failed", reason: expected },
    );
  });
});
