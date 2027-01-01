import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { expectDefined } from "../../test/assertions.js";
import { fakeRunInTx, mockTransportStore } from "../../test/factories.js";
import { someoneThere } from "../../test/someone-there.js";
import { captureLogLines } from "../../test/telegram/harness.js";
import type { ChannelActions } from "../../transport/channel-actions.js";
import type { ReachableChannel } from "../../transport/store/index.js";
import type { AgentStore, Profile } from "../store/index.js";
import type { PipelineDefinitionRow, PipelineStore } from "./store/index.js";
import { tellNarrowedStages } from "./tell-narrowed-stages.js";
import { validPipelineDefinition } from "./test-fixtures.js";

function definition(id: string, userId: string, tools: Array<string[] | undefined>) {
  const row: PipelineDefinitionRow = {
    id,
    userId,
    name: `pipeline-${id}`,
    version: 3,
    sourceText: "source",
    compiled: {
      ...validPipelineDefinition(),
      stages: tools.map((list, i) => ({
        id: `stage-${i}`,
        kind: "agentic" as const,
        instructions: "Work.",
        ...(list !== undefined && { tools: list }),
      })),
    },
    active: true,
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };
  return row;
}

const chat = (platformAddress: string, openedAt: string): ReachableChannel => ({
  channelId: "tg",
  channelType: "telegram",
  platformAddress,
  receive: "routed",
  current: { sessionId: `s-${platformAddress}`, conversationId: "c", openedAt: new Date(openedAt) },
});

function setup(owed: PipelineDefinitionRow[], chats: ReachableChannel[]) {
  const store = mock<PipelineStore>();
  store.listOwedToolNotices.mockResolvedValue(owed);
  store.moveToolNotices.mockImplementation(async (_tx, ids) => ids);
  const agentStore = mock<AgentStore>();
  agentStore.listProfiles.mockResolvedValue([
    mock<Profile>({ id: "p1" }),
    mock<Profile>({ id: "p2" }),
  ]);
  const transportStore = mockTransportStore({
    findReachableChannelsForUserProfile: vi.fn().mockResolvedValue(chats),
  });
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockResolvedValue({
    kind: "performed",
    action: "post_notice",
    outcome: "posted",
  });
  const run = () =>
    tellNarrowedStages({
      runInTx: fakeRunInTx,
      store,
      agentStore,
      transportStore,
      isSomeoneThere: someoneThere(() => false),
      channelActions,
    });
  return { run, store, channelActions };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("tellNarrowedStages", () => {
  it("tells the chat opened last which stages have fewer tools, once", async () => {
    const owed = [
      definition("a", "u1", [undefined, ["mcp__github__*", "web_search"], ["read_file"]]),
    ];
    const { run, store, channelActions } = setup(owed, [
      chat("1", "2026-12-01T00:00:00Z"),
      chat("2", "2026-12-02T00:00:00Z"),
    ]);

    await run();

    expect(channelActions.perform).toHaveBeenCalledTimes(1);
    const [, action] = expectDefined(channelActions.perform.mock.calls[0], "post");
    expect(action).toMatchObject({ kind: "post_notice", platformAddress: "2" });
    const text = "text" in action ? action.text : "";
    expect(text).toContain("pipeline-a, version 3");
    expect(text).toContain("stage-0: has no tool list, so it can only read");
    expect(text).toContain("stage-1: mcp__github__* no longer covers");
    expect(text).not.toContain("stage-2");
    expect(store.moveToolNotices).toHaveBeenCalledExactlyOnceWith(expect.anything(), ["a"], "sent");
    expect(store.moveToolNotices).toHaveBeenCalledBefore(channelActions.perform);
  });

  it("tries the next chat when a post fails", async () => {
    const { run, store, channelActions } = setup(
      [definition("a", "u1", [undefined])],
      [chat("1", "2026-12-01T00:00:00Z"), chat("2", "2026-12-02T00:00:00Z")],
    );
    channelActions.perform.mockResolvedValueOnce({
      kind: "performed",
      action: "post_notice",
      outcome: "post_failed",
    });

    await run();

    expect(
      channelActions.perform.mock.calls.map(([, { platformAddress }]) => platformAddress),
    ).toEqual(["2", "1"]);
    expect(store.moveToolNotices).toHaveBeenCalledExactlyOnceWith(expect.anything(), ["a"], "sent");
  });

  it("tells nobody again once a chat may have it", async () => {
    const { run, store, channelActions } = setup(
      [definition("a", "u1", [undefined])],
      [chat("1", "2026-12-01T00:00:00Z"), chat("2", "2026-12-02T00:00:00Z")],
    );
    channelActions.perform.mockResolvedValue({
      kind: "performed",
      action: "post_notice",
      outcome: "post_unknown",
    });

    await run();

    expect(channelActions.perform).toHaveBeenCalledTimes(1);
    expect(store.moveToolNotices).toHaveBeenCalledExactlyOnceWith(expect.anything(), ["a"], "sent");
  });

  it("still owes a user no chat reaches, and says so in the log", async () => {
    const lines = captureLogLines();
    const { run, store } = setup([definition("a", "u1", [undefined])], []);

    await run();

    expect(store.moveToolNotices).not.toHaveBeenCalled();
    expect(lines.some((line) => line.includes("no chat could be told"))).toBe(true);
  });

  it("owes again what every chat refused", async () => {
    const { run, store, channelActions } = setup(
      [definition("a", "u1", [undefined])],
      [chat("1", "2026-12-01T00:00:00Z")],
    );
    channelActions.perform.mockResolvedValue({ kind: "unsupported" });

    await run();

    expect(store.moveToolNotices.mock.calls.map(([, , to]) => to)).toEqual(["sent", "owed"]);
  });

  it("tells only what it claimed", async () => {
    const { run, store, channelActions } = setup(
      [definition("a", "u1", [undefined]), definition("b", "u1", [undefined])],
      [chat("1", "2026-12-01T00:00:00Z")],
    );
    store.moveToolNotices.mockResolvedValueOnce(["b"]);
    channelActions.perform.mockResolvedValue({ kind: "unsupported" });

    await run();

    const [, action] = expectDefined(channelActions.perform.mock.calls[0], "post");
    const text = "text" in action ? action.text : "";
    expect(text).toContain("pipeline-b");
    expect(text).not.toContain("pipeline-a");
    expect(store.moveToolNotices).toHaveBeenLastCalledWith(expect.anything(), ["b"], "owed");
  });

  it("leaves the mark when it dies in the send, so the next start doesn't tell them twice", async () => {
    const { run, store, channelActions } = setup(
      [definition("a", "u1", [undefined])],
      [chat("1", "2026-12-01T00:00:00Z")],
    );
    channelActions.perform.mockRejectedValue(new Error("the process died"));

    await expect(run()).rejects.toThrow("the process died");

    expect(store.moveToolNotices.mock.calls.map(([, , to]) => to)).toEqual(["sent"]);
  });

  it("tells each user about their own", async () => {
    const { run, store } = setup(
      [definition("a", "u1", [undefined]), definition("b", "u2", [undefined])],
      [chat("1", "2026-12-01T00:00:00Z")],
    );
    await run();
    expect(store.moveToolNotices.mock.calls.map(([, ids]) => ids)).toEqual([["a"], ["b"]]);
  });
});
