import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../test/factories.js";
import type { ChannelActions } from "./channel-actions.js";
import { createCodingProgressActivities } from "./coding-progress.js";
import type { Session, TransportStore } from "./store/index.js";

function session(id: string, channelId: string, platformAddress: string): Session {
  return {
    id,
    channelId,
    platformAddress,
    conversationId: "conv-1",
    status: "active",
    receive: "all",
  };
}

function harness(conversationId: string | null, sessions: Session[]) {
  const transportStore = mock<Pick<TransportStore, "getActiveSessionsForConversation">>();
  transportStore.getActiveSessionsForConversation.mockResolvedValue(sessions);
  const channelActions = mock<ChannelActions>();
  const activities = createCodingProgressActivities({
    runInTx: fakeRunInTx,
    transportStore,
    channelActions,
    taskConversation: async () => conversationId,
  });
  return { transportStore, channelActions, activities };
}

describe("followCodingTask", () => {
  it("asks each active session's channel to follow the task, returning each verdict", async () => {
    const h = harness("conv-1", [session("s1", "tg", "42"), session("s2", "web", "w-1")]);
    h.channelActions.perform
      .mockResolvedValueOnce({
        kind: "performed",
        action: "follow_coding_task",
        outcome: "following",
      })
      .mockResolvedValueOnce({ kind: "unsupported" });

    const follows = await h.activities.followCodingTask({ taskId: "task-1" });

    expect(h.transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
    );
    expect(h.channelActions.perform.mock.calls).toEqual([
      ["tg", { kind: "follow_coding_task", platformAddress: "42", taskId: "task-1" }],
      ["web", { kind: "follow_coding_task", platformAddress: "w-1", taskId: "task-1" }],
    ]);
    // Ids and verdicts only: what history keeps.
    expect(follows).toEqual([
      {
        channelId: "tg",
        verdict: { kind: "performed", action: "follow_coding_task", outcome: "following" },
      },
      { channelId: "web", verdict: { kind: "unsupported" } },
    ]);
  });

  it("follows nothing for a task with no conversation", async () => {
    const h = harness(null, [session("s1", "tg", "42")]);

    expect(await h.activities.followCodingTask({ taskId: "task-1" })).toEqual([]);
    expect(h.transportStore.getActiveSessionsForConversation).not.toHaveBeenCalled();
    expect(h.channelActions.perform).not.toHaveBeenCalled();
  });
});
