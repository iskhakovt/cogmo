import { afterEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeCodingSandbox } from "../../test/coding-fixtures.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { CodingStore } from "./store/index.js";
import {
  buildWorktreeSpec,
  releaseTaskSandbox,
  taskSessionSpec,
  tryResumeTaskSandbox,
  type VerifySession,
  verifySessionSpec,
} from "./task-sandbox.js";
import type { WorktreeAssignment } from "./types.js";

const TASK_ID = "019d0000-0000-7000-8000-000000000abc";

describe("buildWorktreeSpec", () => {
  it("returns the worktree of a host-path assignment", () => {
    const spec = buildWorktreeSpec({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });
    expect(spec).toEqual({ hostPath: "/srv/cogmo/worktrees/cogmo/abc12345" });
  });

  it("throws on a git-remote assignment, which only a terminal row holds", () => {
    expect(() => buildWorktreeSpec({ type: "git-remote", branch: "cogmo/abc12345" })).toThrow(
      /needs a host-path assignment, got git-remote/,
    );
  });
});

const NOW = new Date("2026-01-01T00:00:00Z");
afterEach(() => {
  vi.useRealTimers();
});

// --- taskSessionSpec ---------------------------------------------------------

describe("taskSessionSpec", () => {
  const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
  const AUTH_ENV = { CLAUDE_CODE_OAUTH_TOKEN: "sk-test-oauth" };

  function specFor(assignment: WorktreeAssignment) {
    return taskSessionSpec({
      task: { id: TASK_ID },
      assignment,
      image: "cogmo/devbase:test",
      resourceLimits: { cpus: 1, memory_bytes: 1024, pids: 64 },
      taskTtlMs: 60_000,
      env: AUTH_ENV,
    });
  }

  it("gives the session the branch's base as COGMO_VERIFY_BASE beside the auth env", () => {
    const spec = specFor({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
      baseSha: BASE_SHA,
    });

    expect(spec.env).toEqual({
      ...AUTH_ENV,
      COGMO_VERIFY_BASE: BASE_SHA,
      TESTCONTAINERS_RYUK_DISABLED: "true",
    });
  });

  it("sets no COGMO_VERIFY_BASE for an assignment saved before the base was recorded", () => {
    const spec = specFor({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });

    expect(spec.env).toEqual({ ...AUTH_ENV, TESTCONTAINERS_RYUK_DISABLED: "true" });
  });

  it("keeps the task's home on a volume named after the task", () => {
    const spec = specFor({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });

    expect(spec.homeVolume).toEqual({ volumeName: `cogmo-task-home-${TASK_ID}` });
  });

  it("keeps the container past a late start of the longest CLI session, then for the idle TTL", () => {
    vi.useFakeTimers({ now: NOW });
    const spec = specFor({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });

    expect(spec.expiresAt).toEqual(new Date(NOW.getTime() + 40 * 60_000 + 60_000));
  });

  it("gives the coding session the Docker socket", () => {
    const spec = specFor({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });

    expect(spec.dockerSocket).toBe(true);
  });
});

describe("tryResumeTaskSandbox", () => {
  it("resumes only a container that outlives a CLI session", async () => {
    const { sandbox, setResumable } = fakeCodingSandbox();
    setResumable(true);

    expect(await tryResumeTaskSandbox({ sandbox }, { taskId: TASK_ID })).not.toBeNull();
    expect(sandbox.tryResumeByTaskId).toHaveBeenCalledExactlyOnceWith(TASK_ID, {
      minLifeMs: 40 * 60_000,
    });
  });
});

describe("verifySessionSpec", () => {
  const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
  const WORKTREE = "/srv/cogmo/worktrees/cogmo/abc12345";
  const scratch = { tree: `${WORKTREE}.verify/tree`, cache: `${WORKTREE}.verify/cache` };
  const askpass = { hostDir: "/srv/cogmo/askpass/t", containerDir: "/tmp/cogmo-askpass" };

  function specFor(session: VerifySession, verifyInstallCommand: string | null = null) {
    return verifySessionSpec({
      task: { id: TASK_ID },
      repo: { verifyInstallCommand, verifyTimeoutSeconds: 40 * 60 },
      assignment: {
        type: "host-path",
        branch: "cogmo/abc12345",
        worktreePath: WORKTREE,
        baseSha: BASE_SHA,
      },
      session,
      image: "cogmo/devbase:test",
      resourceLimits: { cpus: 1, memory_bytes: 1024, pids: 64 },
      taskTtlMs: 60_000,
    });
  }

  it.each<[VerifySession, number]>([
    [{ phase: "stage", scratch }, 35],
    [{ phase: "suite", scratch }, 50],
    [{ phase: "publish", askpass }, 30],
  ])(
    "keeps the container past a late start of the longest $phase, then for the idle TTL",
    (session, minutes) => {
      vi.useFakeTimers({ now: NOW });
      expect(specFor(session).expiresAt).toEqual(
        new Date(NOW.getTime() + minutes * 60_000 + 60_000),
      );
    },
  );

  it("stages in the worktree beside the scratch tree and cache, with no Docker socket", () => {
    const spec = specFor({ phase: "stage", scratch });

    expect(spec).toMatchObject({
      worktree: { hostPath: WORKTREE },
      scratch: [
        { hostPath: scratch.tree, containerPath: "/cogmo-verify/tree" },
        { hostPath: scratch.cache, containerPath: "/cogmo-verify/cache" },
      ],
      dockerSocket: false,
    });
    expect(spec.env).toEqual({
      COGMO_VERIFY_BASE: BASE_SHA,
      COGMO_VERIFY_CACHE: "/cogmo-verify/cache",
    });
  });

  it("runs the suite over the scratch tree, never the worktree", () => {
    const spec = specFor({ phase: "suite", scratch });

    expect(spec).toMatchObject({
      worktree: { hostPath: scratch.tree },
      scratch: [{ hostPath: scratch.cache, containerPath: "/cogmo-verify/cache" }],
      dockerSocket: true,
    });
    expect(spec.env).toEqual({
      COGMO_VERIFY_BASE: BASE_SHA,
      COGMO_VERIFY_CACHE: "/cogmo-verify/cache",
      TESTCONTAINERS_RYUK_DISABLED: "true",
    });
  });

  it("cuts the suite of a repo with an install command from the network and the Docker socket", () => {
    const spec = specFor({ phase: "suite", scratch }, "./install");

    expect(spec).toMatchObject({ network: "none", dockerSocket: false });
    // The install itself downloads, and the push reaches the remote.
    expect(specFor({ phase: "stage", scratch }, "./install").network).toBe("bridge");
    expect(specFor({ phase: "publish", askpass }, "./install").network).toBe("bridge");
    expect(specFor({ phase: "suite", scratch }).network).toBe("bridge");
  });

  it("publishes from a read-only worktree with the askpass dir and no Docker socket", () => {
    const spec = specFor({ phase: "publish", askpass });

    expect(spec).toMatchObject({
      worktree: { hostPath: WORKTREE, readOnly: true },
      askpass,
      dockerSocket: false,
    });
    expect(spec).not.toHaveProperty("scratch");
    expect(spec).not.toHaveProperty("env");
  });

  it("gives no session the task's home, and the sessions that run its code no askpass dir", () => {
    const stage = specFor({ phase: "stage", scratch });
    const suite = specFor({ phase: "suite", scratch });

    for (const spec of [stage, suite, specFor({ phase: "publish", askpass })]) {
      expect(spec).not.toHaveProperty("homeVolume");
    }
    expect(stage).not.toHaveProperty("askpass");
    expect(suite).not.toHaveProperty("askpass");
  });
});

describe("releaseTaskSandbox", () => {
  function deps(deleteByTaskId: (taskId: string) => Promise<void>) {
    const store = mock<CodingStore>();
    return { runInTx: fakeRunInTx, store, sandbox: { deleteByTaskId: vi.fn(deleteByTaskId) } };
  }

  it("removes the task's containers and stamps the removal", async () => {
    const d = deps(async () => {});

    expect(await releaseTaskSandbox(d, { taskId: "t", token: "run-1" })).toBe("removed");
    expect(d.sandbox.deleteByTaskId).toHaveBeenCalledWith("t");
    expect(d.store.setTaskSandboxDeletedAt).toHaveBeenCalledWith(
      expect.anything(),
      "t",
      "run-1",
      expect.any(String),
    );
  });

  it("reports a refused removal as unconfirmed, stamping nothing", async () => {
    const d = deps(async () => {
      throw new Error("daemon refused");
    });

    expect(await releaseTaskSandbox(d, { taskId: "t", token: "run-1" })).toBe("unconfirmed");
    expect(d.store.setTaskSandboxDeletedAt).not.toHaveBeenCalled();
  });
});
