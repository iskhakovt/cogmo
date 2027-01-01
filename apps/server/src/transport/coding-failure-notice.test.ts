import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { CodingStore, CodingTaskRow } from "../agent/coding/store/index.js";
import type { CodingTaskFailureNoticeData } from "../temporal/events.js";
import { codingRepoRow, codingTaskRow } from "../test/coding-fixtures.js";
import { fakeRunInTx, mockTransportStore } from "../test/factories.js";
import { fakeNoticeStore } from "../test/notice-store.js";
import { captureLogLines } from "../test/telegram/harness.js";
import type { ChannelActions } from "./channel-actions.js";
import {
  codingFailureNoticeFunction,
  createCodingFailureNoticeActivities,
} from "./coding-failure-notice.js";

const TASK_ID = "019d0000-0000-7000-8000-0000000000aa";
const NOTICE: CodingTaskFailureNoticeData = {
  conversationId: "conv-1",
  taskId: TASK_ID,
  reason: "presubmit_refused",
};
const ROW = codingTaskRow({
  id: TASK_ID,
  failureDetail: "PLANTED-DETAIL",
  worktreeAssignment: { type: "host-path", branch: "cogmo/abc12345", worktreePath: "/w" },
  publishedCommit: { commitSha: "a".repeat(40), treeSha: "b".repeat(40) },
});
const POSTED = { kind: "performed", action: "post_coding_failure", outcome: "posted" } as const;

function setup(
  sessions: Array<{ channelId: string; platformAddress: string }>,
  row: CodingTaskRow | undefined,
) {
  const transportStore = mockTransportStore({
    getActiveSessionsForConversation: vi.fn().mockResolvedValue(sessions),
  });
  const codingStore = mock<Pick<CodingStore, "getTask" | "getRepoById">>();
  codingStore.getTask.mockResolvedValue(row);
  codingStore.getRepoById.mockResolvedValue(codingRepoRow({ name: "skills" }));
  const agentStore = fakeNoticeStore();
  const channelActions = mock<ChannelActions>();
  channelActions.perform.mockResolvedValue(POSTED);
  const activities = createCodingFailureNoticeActivities({
    runInTx: fakeRunInTx,
    agentStore,
    transportStore,
    codingStore,
    channelActions,
  });
  return { activities, agentStore, transportStore, codingStore, channelActions };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("codingFailureNoticeFunction", () => {
  it("runs once per failure-notice event, unlaned and uncancellable", () => {
    expect(codingFailureNoticeFunction).toMatchObject({
      id: "coding-failure-notice",
      trigger: "coding/task/failure-notice",
      workflowType: "codingFailureNoticeWorkflow",
      where: null,
      lane: null,
      cancelOn: null,
      idempotency: null,
    });
  });
});

describe("postCodingFailureNotice", () => {
  it("names no branch for a task that never pushed one", async () => {
    const { activities, channelActions } = setup([{ channelId: "tg", platformAddress: "42" }], {
      ...ROW,
      publishedCommit: null,
    });

    await activities.postCodingFailureNotice({ ...NOTICE, reason: "verify_failed" });

    expect(channelActions.perform).toHaveBeenCalledWith(
      "tg",
      expect.objectContaining({ kind: "post_coding_failure", branch: null }),
    );
  });

  it("names the branch a release without `published_commit` pushed, on its pre-submit verdict", async () => {
    const { activities, channelActions } = setup([{ channelId: "tg", platformAddress: "42" }], {
      ...ROW,
      publishedCommit: null,
      presubmitVerdict: {
        kind: "stale_base",
        checkedAt: "2026-01-01T00:00:00.000Z",
        releaseVersion: "1.0.0",
        runId: "run-1",
        fixPass: 0,
        sha: "a".repeat(40),
        mainSha: "e".repeat(40),
      },
    });

    await activities.postCodingFailureNotice({ ...NOTICE, reason: "presubmit_stale_base" });

    expect(channelActions.perform).toHaveBeenCalledWith(
      "tg",
      expect.objectContaining({ branch: "cogmo/abc12345" }),
    );
  });

  it("posts the reason, with the row's detail and branch, to every chat of a channel", async () => {
    const { activities, transportStore, codingStore, channelActions } = setup(
      [
        { channelId: "tg", platformAddress: "42" },
        { channelId: "tg", platformAddress: "43" },
      ],
      ROW,
    );

    const posts = await activities.postCodingFailureNotice(NOTICE);

    expect(transportStore.getActiveSessionsForConversation).toHaveBeenCalledWith(
      expect.anything(),
      "conv-1",
    );
    expect(codingStore.getTask).toHaveBeenCalledWith(expect.anything(), TASK_ID);
    const action = {
      kind: "post_coding_failure",
      taskId: TASK_ID,
      reason: "presubmit_refused",
      detail: "PLANTED-DETAIL",
      branch: "cogmo/abc12345",
    };
    expect(channelActions.perform.mock.calls).toEqual([
      ["tg", { ...action, platformAddress: "42" }],
      ["tg", { ...action, platformAddress: "43" }],
    ]);
    // Ids and verdicts only: what history keeps.
    expect(posts).toEqual([
      { channelId: "tg", result: POSTED },
      { channelId: "tg", result: POSTED },
    ]);
  });

  it("returns each channel's verdict, logging by id the ones nothing was posted on", async () => {
    const lines = captureLogLines();
    const { activities, channelActions } = setup(
      [
        { channelId: "tg", platformAddress: "42" },
        { channelId: "web", platformAddress: "tab-1" },
        { channelId: "stopped", platformAddress: "44" },
      ],
      ROW,
    );
    const failed = { ...POSTED, outcome: "post_failed" } as const;
    channelActions.perform
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ kind: "unsupported" })
      .mockResolvedValueOnce({ kind: "no_channel" });

    expect(await activities.postCodingFailureNotice(NOTICE)).toEqual([
      { channelId: "tg", result: failed },
      { channelId: "web", result: { kind: "unsupported" } },
      { channelId: "stopped", result: { kind: "no_channel" } },
    ]);
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({ taskId: TASK_ID, channelId: "web", result: "unsupported" }),
      expect.objectContaining({ taskId: TASK_ID, channelId: "stopped", result: "no_channel" }),
      expect.objectContaining({ notice: `coding-failure:${TASK_ID}`, reason: "post_failed" }),
    ]);
    expect(lines.join("")).not.toContain("PLANTED-DETAIL");
    expect(lines.join("")).not.toContain("cogmo/abc12345");
  });

  it("posts to the other chats while one channel's send hangs", async () => {
    const { activities, channelActions } = setup(
      [
        { channelId: "stuck", platformAddress: "42" },
        { channelId: "tg", platformAddress: "43" },
      ],
      ROW,
    );
    const stuck = Promise.withResolvers<typeof POSTED>();
    channelActions.perform.mockReturnValueOnce(stuck.promise);

    const posts = activities.postCodingFailureNotice(NOTICE);

    await vi.waitFor(() =>
      expect(channelActions.perform.mock.calls.map(([channelId]) => channelId)).toEqual([
        "stuck",
        "tg",
      ]),
    );
    stuck.resolve(POSTED);
    await posts;
  });

  it("tells the agent of the task's failure, as of the task's profile and origin", async () => {
    const { activities, agentStore } = setup([{ channelId: "tg", platformAddress: "42" }], {
      ...ROW,
      profileId: "p-1",
      origin: "origin:unclassed",
    });
    const insert = vi.spyOn(agentStore, "insertNotice");

    await activities.postCodingFailureNotice(NOTICE);

    expect(insert).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "coding_failure", key: `coding-failure:${TASK_ID}` },
      expect.objectContaining({
        about: {
          subject: `skills, task ${TASK_ID}`,
          profileId: "p-1",
          origin: { kind: "unclassed" },
        },
      }),
    );
  });

  it("posts once when the activity runs again after its result was lost", async () => {
    const { activities, channelActions } = setup([{ channelId: "tg", platformAddress: "42" }], ROW);

    await activities.postCodingFailureNotice(NOTICE);

    expect(await activities.postCodingFailureNotice(NOTICE)).toEqual([]);
    expect(channelActions.perform).toHaveBeenCalledTimes(1);
  });

  it("posts nothing when the conversation has no active session", async () => {
    const { activities, channelActions } = setup([], ROW);

    expect(await activities.postCodingFailureNotice(NOTICE)).toEqual([]);
    expect(channelActions.perform).not.toHaveBeenCalled();
  });

  it.each([
    ["no row", undefined],
    ["a row with no branch", codingTaskRow({ id: TASK_ID, worktreeAssignment: null })],
  ])("throws on %s, posting nothing", async (_label, row) => {
    const { activities, channelActions } = setup([{ channelId: "tg", platformAddress: "42" }], row);

    await expect(activities.postCodingFailureNotice(NOTICE)).rejects.toThrow(
      `coding task ${TASK_ID} has no row or no branch to announce`,
    );
    expect(channelActions.perform).not.toHaveBeenCalled();
  });
});
