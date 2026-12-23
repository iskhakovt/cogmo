import { expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import type { ChannelActions } from "./channel-actions.js";
import { postSkillRejection } from "./post-skill-rejection.js";

it("posts the rejection's name and errors to every chat on the conversation", async () => {
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi.fn().mockResolvedValue([
      { channelId: "tg", platformAddress: "42" },
      { channelId: "tg", platformAddress: "43" },
    ]),
  });
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockResolvedValue({ kind: "unsupported" });

  await postSkillRejection(
    { runInTx: fakeRunInTx, transportStore, channelActions },
    {
      conversationId: "conv-1",
      taskId: "task-1",
      skillName: "echo",
      gitSha: "abc1234",
      errors: ["ruff: E501"],
    },
  );

  expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
    expect.anything(),
    "conv-1",
  );
  const outcome = {
    status: "rejected",
    taskId: "task-1",
    skillName: "echo",
    gitSha: "abc1234",
    errors: ["ruff: E501"],
  };
  expect(channelActions.perform.mock.calls).toEqual([
    ["tg", { kind: "post_skill_deploy_outcome", platformAddress: "42", outcome }],
    ["tg", { kind: "post_skill_deploy_outcome", platformAddress: "43", outcome }],
  ]);
});
