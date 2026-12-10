import { beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { logger } from "../../logger.js";
import type { SandboxCapabilities } from "../../sandbox/index.js";
import { codingRepoRow } from "../../test/coding-fixtures.js";
import { fakeRunInTx, makeStepRun, nullStepSendEvent } from "../../test/factories.js";
import type { CodingRun } from "./coding-run.js";
import type { CodingStore } from "./store/index.js";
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
const BRANCH = "cogmo/019e0df3be2c";
const MOVED_MAIN = "2222222222222222222222222222222222222222";
const PARENT_HEAD = "4444444444444444444444444444444444444444";
const SAVED = "3333333333333333333333333333333333333333";
const REPO = codingRepoRow({ name: "skills", localPath: "/srv/skills.git" });
const WORKTREES_DIR = "/srv/worktrees";
const WORKTREE_PATH = `${WORKTREES_DIR}/skills/019e0df3be2c`;

function capabilities(
  workingTreeTransport: SandboxCapabilities["workingTreeTransport"],
): SandboxCapabilities {
  return {
    siblingContainers: "sandbox-internal",
    hostBindMount: workingTreeTransport === "bind-mount",
    customImage: true,
    volumes: "managed",
    workingTreeTransport,
    depsCacheSharing: "per-sandbox",
    noNetworkSessions: false,
  };
}

function harness(transport: SandboxCapabilities["workingTreeTransport"]) {
  const store = mock<CodingStore>();
  store.setTaskWorktreeAssignment.mockImplementation(async (_tx, _id, assignment) => {
    effects.push(`persist ${JSON.stringify(assignment)}`);
  });
  const run: CodingRun = {
    taskId: TASK_ID,
    runId: "run-1",
    stepRun: makeStepRun(),
    stepSendEvent: nullStepSendEvent(),
    log: logger,
  };
  const deps = {
    runInTx: fakeRunInTx,
    store,
    sandbox: { capabilities: capabilities(transport) },
    worktreesDir: WORKTREES_DIR,
  };
  const assigned: WorktreeAssignment[] = [];
  const allocate = (persisted: WorktreeAssignment | null) =>
    allocateTaskWorktree(run, deps, {
      repo: REPO,
      persisted,
      onAssigned: (assignment) => assigned.push(assignment),
    });
  return { store, allocate, assigned };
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
    const h = harness("bind-mount");

    const outcome = await h.allocate(null);

    const expected = {
      type: "host-path",
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
      baseSha: PARENT_HEAD,
    };
    expect(outcome).toEqual(expected);
    expect(h.assigned).toEqual([expected]);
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
    });
  });

  it("a retry cuts at the saved base after the parent's HEAD moved, writing nothing", async () => {
    const h = harness("bind-mount");
    worktreeMocks.readHeadSha.mockResolvedValue(MOVED_MAIN);
    const saved: WorktreeAssignment = {
      type: "host-path",
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
      baseSha: SAVED,
    };

    const outcome = await h.allocate(saved);

    expect(outcome).toEqual(saved);
    expect(effects).toEqual([`cut ${SAVED}`]);
    expect(h.store.setTaskWorktreeAssignment).not.toHaveBeenCalled();
  });

  it("an assignment saved before the base was recorded cuts at the parent's HEAD", async () => {
    const h = harness("bind-mount");
    const legacy: WorktreeAssignment = {
      type: "host-path",
      branch: BRANCH,
      worktreePath: WORKTREE_PATH,
    };

    const outcome = await h.allocate(legacy);

    expect(outcome).toEqual(legacy);
    expect(effects).toEqual(["cut null"]);
  });

  it("an empty parent saves no base and cuts as without one", async () => {
    const h = harness("bind-mount");
    worktreeMocks.readHeadSha.mockResolvedValue(null);

    const outcome = await h.allocate(null);

    const expected = { type: "host-path", branch: BRANCH, worktreePath: WORKTREE_PATH };
    expect(outcome).toStrictEqual(expected);
    expect(h.assigned).toStrictEqual([expected]);
    expect(effects).toEqual([`persist ${JSON.stringify(expected)}`, "cut null"]);
  });

  it("saves no assignment when the base cannot be read", async () => {
    const h = harness("bind-mount");
    worktreeMocks.readHeadSha.mockRejectedValue(new Error("HEAD names no commit"));

    await expect(h.allocate(null)).rejects.toThrow("HEAD names no commit");

    expect(h.assigned).toEqual([]);
    expect(h.store.setTaskWorktreeAssignment).not.toHaveBeenCalled();
    expect(worktreeMocks.allocateWorktree).not.toHaveBeenCalled();
  });
});

describe("allocateTaskWorktree's invariants", () => {
  it("throws on a persisted git-remote assignment, cutting nothing", async () => {
    const h = harness("bind-mount");

    await expect(
      h.allocate({ type: "git-remote", branch: BRANCH, baseSha: SAVED }),
    ).rejects.toThrow("allocate-worktree requires a host-path assignment, got git-remote");

    expect(effects).toEqual([]);
  });

  it("throws on a backend without a bind mount, saving and cutting nothing", async () => {
    const h = harness("git-remote");

    await expect(h.allocate(null)).rejects.toThrow(
      "coding needs a bind-mount backend, got git-remote",
    );

    expect(effects).toEqual([]);
    expect(h.assigned).toEqual([]);
  });
});
