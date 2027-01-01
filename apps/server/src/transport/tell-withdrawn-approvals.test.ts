import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import { fakeNoticeStore } from "../test/notice-store.js";
import type { ChannelActions } from "./channel-actions.js";
import { tellWithdrawnApprovals } from "./tell-withdrawn-approvals.js";

function setup() {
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
  return {
    deps: { runInTx: fakeRunInTx, agentStore: fakeNoticeStore(), transportStore, channelActions },
    transportStore,
    channelActions,
  };
}

describe("tellWithdrawnApprovals", () => {
  it("posts the command that shows each change to the conversation's chats", async () => {
    const { deps, channelActions, transportStore } = setup();

    await tellWithdrawnApprovals(deps, {
      serverName: "github",
      tools: ["create_issue", "close_issue"],
      conversationId: "c-1",
    });

    expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
      expect.anything(),
      "c-1",
    );
    expect(channelActions.perform).toHaveBeenCalledExactlyOnceWith("ch-1", {
      kind: "post_notice",
      platformAddress: "42",
      text: [
        'The MCP server "github" changed 2 tools you approved, so Cogmo won\'t call them until you approve the change. To see it:',
        "/mcp approve github create_issue",
        "/mcp approve github close_issue",
        "The server's other tools still work.",
      ].join("\n"),
    });
  });

  it("records a notice for each withdrawal", async () => {
    const { deps } = setup();
    const call = { serverName: "github", tools: ["create_issue"], conversationId: "c-1" };

    await tellWithdrawnApprovals(deps, call);
    await tellWithdrawnApprovals(deps, call);

    const sent = expect.objectContaining({ kind: "approvals_withdrawn", status: "sent" });
    expect([...deps.agentStore.rows.values()]).toEqual([sent, sent]);
  });

  it("posts nothing for a call with no conversation", async () => {
    const { deps, channelActions } = setup();
    await tellWithdrawnApprovals(deps, { serverName: "github", tools: ["create_issue"] });
    expect(channelActions.perform).not.toHaveBeenCalled();
  });
});
