import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import { codingRepoRow, codingTaskRow, FIXTURE_TASK_ID } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { NoticeStore } from "../store/index.js";
import { type AnnounceTaskFailureDeps, announceTaskFailure } from "./announce-task-failure.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";
import type { CodingTaskFailureReason } from "./types.js";

const CONV_ID = "019d0000-0000-7000-8000-000000000777";
const ASSIGNMENT = {
  type: "host-path",
  branch: "cogmo/abc12345",
  worktreePath: "/tmp/worktrees/abc12345",
} as const;

function harness(opts: { repoName?: string; task?: Partial<CodingTaskRow> | null } = {}) {
  const store = mock<CodingStore>();
  store.getTask.mockResolvedValue(
    opts.task === null
      ? undefined
      : codingTaskRow({
          conversationId: CONV_ID,
          worktreeAssignment: ASSIGNMENT,
          status: "failed",
          ...opts.task,
        }),
  );
  store.getRepoById.mockResolvedValue(codingRepoRow({ name: opts.repoName ?? "skills" }));
  const publisher = mock<EventPublisher>();
  const agentStore = mock<Pick<NoticeStore, "insertNotice">>();
  const deps: AnnounceTaskFailureDeps = { runInTx: fakeRunInTx, store, agentStore, publisher };
  return { deps, publisher, store, agentStore };
}

const failed = (reason: CodingTaskFailureReason) => ({ taskId: FIXTURE_TASK_ID, reason });

describe("announceTaskFailure", () => {
  it.each([
    "presubmit_refused",
    "presubmit_stale_base",
    "install_failed",
    "install_unavailable",
  ] as const)(
    "emits a skills-repo task's %s as a failure notice under its task's id",
    async (reason) => {
      const h = harness({ task: { failureDetail: "the detail" } });

      const outcome = await announceTaskFailure(h.deps, failed(reason));

      expect(outcome).toEqual({ kind: "announced" });
      expect(h.publisher.send).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "coding/task/failure-notice",
          data: {
            conversationId: CONV_ID,
            taskId: FIXTURE_TASK_ID,
            reason,
          },
          id: `failure-notice-${FIXTURE_TASK_ID}`,
        }),
      );
    },
  );

  it.each([
    "usage_limited",
    "verify_failed",
    "pr_open_failed",
    "run_terminated",
    "unexpected_error",
  ] as const)("announces no %s, which a run renders or no notice covers", async (reason) => {
    const h = harness();

    expect(await announceTaskFailure(h.deps, failed(reason))).toEqual({
      kind: "skipped",
      reason: "reason_not_announced",
    });
    expect(h.publisher.send).not.toHaveBeenCalled();
  });

  it.each(["cli_exit_error", "usage_limited", "verify_failed", "unexpected_error"] as const)(
    "announces a %s after a fix pass, which no run renders either",
    async (reason) => {
      const h = harness({ task: { presubmitFixPasses: 1, failureDetail: "the detail" } });

      expect(await announceTaskFailure(h.deps, failed(reason))).toEqual({
        kind: "announced",
      });
      expect(h.publisher.send).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "coding/task/failure-notice",
          data: { conversationId: CONV_ID, taskId: FIXTURE_TASK_ID, reason },
        }),
      );
    },
  );

  it("announces nothing after a fix pass on another repo", async () => {
    const h = harness({ repoName: "cogmo", task: { presubmitFixPasses: 1 } });

    expect(await announceTaskFailure(h.deps, failed("verify_failed"))).toEqual({
      kind: "skipped",
      reason: "not_skills_repo",
    });
  });

  it.each([
    ["on another repo", { repoName: "cogmo" }, "presubmit_refused", "cogmo"],
    ["a run renders", {}, "verify_failed", "skills"],
  ] as const)("tells the agent alone of a failure %s", async (_case, opts, reason, repo) => {
    const task = { profileId: "p-1", origin: null, failureDetail: "the detail" };
    const h = harness({ ...opts, task });

    await announceTaskFailure(h.deps, failed(reason));

    expect(h.agentStore.insertNotice).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      { kind: "coding_failure", key: `coding-failure:${FIXTURE_TASK_ID}` },
      {
        status: "unposted",
        conversationId: CONV_ID,
        text: expect.stringContaining("the detail"),
        about: {
          subject: `${repo}, task ${FIXTURE_TASK_ID}`,
          profileId: "p-1",
          origin: { kind: "unknown" },
        },
      },
    );
    expect(h.publisher.send).not.toHaveBeenCalled();
  });

  it("tells no agent of a task whose profile isn't recorded", async () => {
    const h = harness({ repoName: "cogmo" });

    await announceTaskFailure(h.deps, failed("verify_failed"));

    expect(h.agentStore.insertNotice).not.toHaveBeenCalled();
  });

  it("announces nothing on another repo", async () => {
    const h = harness({ repoName: "cogmo" });

    expect(await announceTaskFailure(h.deps, failed("presubmit_refused"))).toEqual({
      kind: "skipped",
      reason: "not_skills_repo",
    });
    expect(h.publisher.send).not.toHaveBeenCalled();
  });

  it("announces nothing for a task with no conversation", async () => {
    const h = harness({ task: { conversationId: null, triggerSource: "evolution" } });

    expect(await announceTaskFailure(h.deps, failed("presubmit_stale_base"))).toEqual({
      kind: "skipped",
      reason: "no_conversation",
    });
    expect(h.publisher.send).not.toHaveBeenCalled();
  });

  it.each([
    ["on another repo", "cogmo", "not_skills_repo"],
    ["no notice covers", "skills", "reason_not_announced"],
  ])("tells no agent of a failure %s with no conversation", async (_case, repoName, reason) => {
    const task = { conversationId: null, triggerSource: "evolution", profileId: "p-1" } as const;
    const h = harness({ repoName, task });

    expect(await announceTaskFailure(h.deps, failed("no_plan_produced"))).toEqual({
      kind: "skipped",
      reason,
    });
    expect(h.agentStore.insertNotice).not.toHaveBeenCalled();
  });

  it("throws on a task row that is gone, which no writer deletes", async () => {
    const h = harness({ task: null });

    await expect(announceTaskFailure(h.deps, failed("presubmit_refused"))).rejects.toThrow(
      /is missing after it failed/,
    );
    expect(h.publisher.send).not.toHaveBeenCalled();
  });

  it("throws on a task whose repo is gone, which the foreign key holds", async () => {
    const h = harness({});
    h.store.getRepoById.mockResolvedValue(undefined);

    await expect(announceTaskFailure(h.deps, failed("presubmit_refused"))).rejects.toThrow(
      /coding repo .* is missing/,
    );
    expect(h.publisher.send).not.toHaveBeenCalled();
  });

  it("throws on a pre-submit failure with no branch, which the verify run guarantees", async () => {
    const h = harness({ task: { worktreeAssignment: null } });

    await expect(announceTaskFailure(h.deps, failed("presubmit_refused"))).rejects.toThrow(
      /no worktree_assignment/,
    );
    expect(h.publisher.send).not.toHaveBeenCalled();
  });
});
