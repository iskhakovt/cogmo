import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import { captureLogLines } from "../test/telegram/harness.js";
import type { ChannelActions } from "./channel-actions.js";
import { performOnSessions } from "./perform-on-sessions.js";

const FOLLOWING = {
  kind: "performed",
  action: "follow_coding_task",
  outcome: "following",
} as const;

function setup(sessions: Array<{ channelId: string; platformAddress: string }>) {
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi.fn().mockResolvedValue(sessions),
  });
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockResolvedValue(FOLLOWING);
  const run = () =>
    performOnSessions(
      { runInTx: fakeRunInTx, transportStore, channelActions },
      {
        conversationId: "conv-1",
        actionFor: (platformAddress) => ({
          kind: "follow_coding_task" as const,
          platformAddress,
          taskId: "task-1",
        }),
        ids: { taskId: "task-1" },
      },
    );
  return { run, transportStore, channelActions };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("performOnSessions", () => {
  it("acts in every active session, two chats of one channel included", async () => {
    const { run, transportStore, channelActions } = setup([
      { channelId: "tg", platformAddress: "42" },
      { channelId: "tg", platformAddress: "43" },
    ]);

    expect(await run()).toEqual([
      { channelId: "tg", result: FOLLOWING },
      { channelId: "tg", result: FOLLOWING },
    ]);
    expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
    );
    expect(channelActions.perform.mock.calls).toEqual([
      ["tg", { kind: "follow_coding_task", platformAddress: "42", taskId: "task-1" }],
      ["tg", { kind: "follow_coding_task", platformAddress: "43", taskId: "task-1" }],
    ]);
  });

  it("acts in the other sessions while one hangs, and keeps the sessions' order", async () => {
    const { run, channelActions } = setup([
      { channelId: "stuck", platformAddress: "42" },
      { channelId: "tg", platformAddress: "43" },
    ]);
    const stuck = Promise.withResolvers<typeof FOLLOWING>();
    channelActions.perform.mockReturnValueOnce(stuck.promise);

    const running = run();

    await vi.waitFor(() => expect(channelActions.perform).toHaveBeenCalledTimes(2));
    stuck.resolve(FOLLOWING);
    expect((await running).map(({ channelId }) => channelId)).toEqual(["stuck", "tg"]);
  });

  it("returns the verdict of a channel that can't act, and logs it with the ids", async () => {
    const lines = captureLogLines();
    const { run, channelActions } = setup([
      { channelId: "web", platformAddress: "tab-1" },
      { channelId: "stopped", platformAddress: "44" },
    ]);
    channelActions.perform
      .mockResolvedValueOnce({ kind: "unsupported" })
      .mockResolvedValueOnce({ kind: "no_channel" });

    expect(await run()).toEqual([
      { channelId: "web", result: { kind: "unsupported" } },
      { channelId: "stopped", result: { kind: "no_channel" } },
    ]);
    const named = { taskId: "task-1", action: "follow_coding_task" };
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ ...named, channelId: "web", result: "unsupported" }),
      expect.objectContaining({ ...named, channelId: "stopped", result: "no_channel" }),
    ]);
  });

  it("does nothing without an active session", async () => {
    const { run, channelActions } = setup([]);

    expect(await run()).toEqual([]);
    expect(channelActions.perform).not.toHaveBeenCalled();
  });
});
