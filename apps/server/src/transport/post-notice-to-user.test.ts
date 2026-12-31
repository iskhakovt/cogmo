import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { AgentStore, Profile } from "../agent/store/index.js";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import type { ChannelActions } from "./channel-actions.js";
import { postNoticeToUser } from "./post-notice-to-user.js";
import type { ReachableChannel } from "./store/index.js";

const chat = (platformAddress: string, openedAt: string): ReachableChannel => ({
  channelId: "tg",
  channelType: "telegram",
  platformAddress,
  receive: "routed",
  current: { sessionId: `s-${platformAddress}`, conversationId: "c", openedAt: new Date(openedAt) },
});
const OLDER = chat("1", "2026-12-01T00:00:00Z");
const NEWER = chat("2", "2026-12-02T00:00:00Z");

function setup(chats: ReachableChannel[]) {
  const agentStore = mock<AgentStore>();
  // Both profiles reach every chat, so each comes up twice.
  agentStore.listProfiles.mockResolvedValue([
    mock<Profile>({ id: "p1" }),
    mock<Profile>({ id: "p2" }),
  ]);
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockResolvedValue({
    kind: "performed",
    action: "post_notice",
    outcome: "posted",
  });
  const transportStore = mockTransportStore({
    findReachableChannelsForUserProfile: vi.fn().mockResolvedValue(chats),
  });
  const deps = { runInTx: fakeRunInTx, agentStore, transportStore, channelActions };
  const asked = () => channelActions.perform.mock.calls.map(([, action]) => action.platformAddress);
  return { channelActions, asked, post: () => postNoticeToUser(deps, "u1", "news") };
}

describe("postNoticeToUser", () => {
  it("posts once, to the chat opened last", async () => {
    const { post, channelActions } = setup([OLDER, NEWER]);

    expect(await post()).toBe(true);
    expect(channelActions.perform).toHaveBeenCalledExactlyOnceWith("tg", {
      kind: "post_notice",
      platformAddress: "2",
      text: "news",
    });
  });

  it("goes on to the next chat when a post fails, and asks each once", async () => {
    const { post, channelActions, asked } = setup([OLDER, NEWER]);
    channelActions.perform.mockResolvedValue({
      kind: "performed",
      action: "post_notice",
      outcome: "post_failed",
    });

    expect(await post()).toBe(false);
    expect(asked()).toEqual(["2", "1"]);
  });

  it("is false for a user no chat reaches", async () => {
    expect(await setup([]).post()).toBe(false);
  });
});
