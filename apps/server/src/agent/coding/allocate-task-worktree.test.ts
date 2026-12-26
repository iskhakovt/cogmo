import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { codingRepoRow, codingTaskRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { CodingStore, CodingTriggerSource } from "./store/index.js";
import type { WorktreeAssignment } from "./types.js";

/** Each git and store effect the step had, in order. */
const effects = vi.hoisted((): string[] => []);

const worktreeMocks = vi.hoisted(() => ({
  allocateWorktree: vi.fn<(args: { branch: string; baseSha: string | null }) => Promise<void>>(),
  readHeadSha: vi.fn<(repoPath: string) => Promise<string | null>>(),
}));
vi.mock("./worktree.js", () => worktreeMocks);

import { allocateTaskWorktree } from "./allocate-task-worktree.js";

const TASK_ID = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
const BRANCH = `cogmo/${TASK_ID}`;
const MOVED_MAIN = "2222222222222222222222222222222222222222";
const PARENT_HEAD = "4444444444444444444444444444444444444444";
const SAVED = "3333333333333333333333333333333333333333";
const REPO = codingRepoRow({ name: "skills", localPath: "/srv/skills.git" });
const WORKTREES_DIR = "/srv/worktrees";
const TOKEN = "coding-task-start-x@run-1";
const SIGNAL = new AbortController().signal;
const WORKTREE_PATH = `${WORKTREES_DIR}/skills/${TASK_ID}`;

function harness(triggerSource: CodingTriggerSource) {
  const store = mock<CodingStore>();
  let persisted: WorktreeAssignment | null = null;
  store.getTask.mockImplementation(async () =>
    codingTaskRow({
      id: TASK_ID,
      repoId: REPO.id,
      triggerSource,
      worktreeAssignment: persisted,
    }),
  );
  store.getRepoById.mockResolvedValue(REPO);
  store.setOwnedTaskFields.mockImplementation(async (_tx, _id, _token, fields) => {
    effects.push(`persist ${JSON.stringify(fields.worktreeAssignment)}`);
    return { kind: "written" };
  });
  const deps = {
    runInTx: fakeRunInTx,
    store,
    worktreesDir: WORKTREES_DIR,
  };
  const allocate = (saved: WorktreeAssignment | null) => {
    persisted = saved;
    return allocateTaskWorktree(deps, { taskId: TASK_ID, token: TOKEN }, SIGNAL);
  };
  return { store, allocate };
}

beforeEach(() => {
  effects.length = 0;
  worktreeMocks.readHeadSha.mockImplementation(async (repoPath) => {
    effects.push(`read HEAD of ${repoPath}`);
    return PARENT_HEAD;
  });
  worktreeMocks.allocateWorktree.mockImplementation(async ({ baseSha }) => {
    effects.push(`cut ${baseSha}`);
  });
});

describe("allocateTaskWorktree on host-path", () => {
  it("reads the parent's HEAD, saves it with the assignment, then cuts the branch at it", async () => {
    const h = harness("user");

    const outcome = await h.allocate(null);

    const expected = {
      type: "host-path",
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
      baseSha: PARENT_HEAD,
    };
    expect(outcome._unsafeUnwrap()).toBe("allocated");
    expect(h.store.setOwnedTaskFields).toHaveBeenCalledWith(expect.anything(), TASK_ID, TOKEN, {
      worktreeAssignment: expected,
    });
    expect(effects).toEqual([
      `read HEAD of ${REPO.localPath}`,
      `persist ${JSON.stringify(expected)}`,
      `cut ${PARENT_HEAD}`,
    ]);
    expect(worktreeMocks.allocateWorktree).toHaveBeenCalledWith({
      repoPath: REPO.localPath,
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
      remoteUrl: REPO.remoteUrl,
      baseSha: PARENT_HEAD,
      seed: null,
      // The activity's cancellation stops the clone.
      signal: SIGNAL,
    });
  });

  it.each([
    ["evolution", `cogmo/${TASK_ID}`],
    ["signal_pipeline", `cogmo/${TASK_ID}`],
    ["skill_draft", `draft/${TASK_ID}`],
  ] as const)(
    "names a %s task's branch %s, its directory the task's id",
    async (source, branch) => {
      const h = harness(source);

      expect((await h.allocate(null))._unsafeUnwrap()).toBe("allocated");

      expect(worktreeMocks.allocateWorktree).toHaveBeenCalledWith(
        expect.objectContaining({ branch, worktreePath: WORKTREE_PATH }),
      );
    },
  );

  it("passes the task's seed on", async () => {
    const h = harness("skill_draft");
    const from = { commitSha: SAVED, path: "skills/echo" };
    h.store.getTask.mockResolvedValue(
      codingTaskRow({
        id: TASK_ID,
        repoId: REPO.id,
        triggerSource: "skill_draft",
        seed: { from, findings: "ruff: E501" },
      }),
    );

    expect((await h.allocate(null))._unsafeUnwrap()).toBe("allocated");

    expect(worktreeMocks.allocateWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ baseSha: PARENT_HEAD, seed: { from, findings: "ruff: E501" } }),
    );
  });

  it("a task named before keeps its names", async () => {
    const h = harness("user");
    const named: WorktreeAssignment = {
      type: "host-path",
      branch: "cogmo/019e0df3be2c",
      worktreePath: `${WORKTREES_DIR}/skills/019e0df3be2c`,
      baseSha: SAVED,
    };

    expect((await h.allocate(named))._unsafeUnwrap()).toBe("allocated");

    expect(worktreeMocks.allocateWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ branch: named.branch, worktreePath: named.worktreePath }),
    );
    expect(h.store.setOwnedTaskFields).not.toHaveBeenCalled();
  });

  it("a retry cuts at the saved base after the parent's HEAD moved, writing nothing", async () => {
    const h = harness("user");
    worktreeMocks.readHeadSha.mockResolvedValue(MOVED_MAIN);
    const saved: WorktreeAssignment = {
      type: "host-path",
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
      baseSha: SAVED,
    };

    const outcome = await h.allocate(saved);

    expect(outcome._unsafeUnwrap()).toBe("allocated");
    expect(effects).toEqual([`cut ${SAVED}`]);
    expect(h.store.setOwnedTaskFields).not.toHaveBeenCalled();
  });

  it("an assignment saved before the base was recorded cuts at the parent's HEAD", async () => {
    const h = harness("user");
    const legacy: WorktreeAssignment = {
      type: "host-path",
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
    };

    const outcome = await h.allocate(legacy);

    expect(outcome._unsafeUnwrap()).toBe("allocated");
    expect(effects).toEqual(["cut null"]);
  });

  it("an empty parent saves no base and cuts as without one", async () => {
    const h = harness("user");
    worktreeMocks.readHeadSha.mockResolvedValue(null);

    const outcome = await h.allocate(null);

    const expected = { type: "host-path", branch: BRANCH, worktreePath: WORKTREE_PATH };
    expect(outcome._unsafeUnwrap()).toBe("allocated");
    expect(effects).toEqual([`persist ${JSON.stringify(expected)}`, "cut null"]);
  });

  it("saves no assignment when the base cannot be read", async () => {
    const h = harness("user");
    worktreeMocks.readHeadSha.mockRejectedValue(new Error("HEAD names no commit"));

    await expect(h.allocate(null)).rejects.toThrow("HEAD names no commit");

    expect(h.store.setOwnedTaskFields).not.toHaveBeenCalled();
    expect(worktreeMocks.allocateWorktree).not.toHaveBeenCalled();
  });
});

describe("allocateTaskWorktree for a run that lost the task", () => {
  it("cuts nothing once the assignment's write finds the task moved on", async () => {
    const h = harness("user");
    h.store.setOwnedTaskFields.mockResolvedValue({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });

    const outcome = await h.allocate(null);

    expect(outcome._unsafeUnwrapErr()).toEqual({ kind: "left", via: "ended", status: "cancelled" });
    expect(worktreeMocks.allocateWorktree).not.toHaveBeenCalled();
  });
});

describe("allocateTaskWorktree's invariants", () => {
  it("throws on a persisted git-remote assignment, cutting nothing", async () => {
    const h = harness("user");

    await expect(
      h.allocate({ type: "git-remote", branch: BRANCH, baseSha: SAVED }),
    ).rejects.toThrow("allocateTaskWorktree requires a host-path assignment, got git-remote");

    expect(effects).toEqual([]);
  });
});
