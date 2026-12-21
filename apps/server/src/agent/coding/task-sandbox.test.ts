import { describe, expect, it } from "vitest";
import { buildWorktreeSpec, taskSessionSpec } from "./task-sandbox.js";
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

// --- taskSessionSpec ---------------------------------------------------------

describe("taskSessionSpec", () => {
  const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
  const AUTH_ENV = { CLAUDE_CODE_OAUTH_TOKEN: "sk-test-oauth" };

  function specFor(assignment: WorktreeAssignment) {
    return taskSessionSpec({
      task: { id: TASK_ID },
      assignment,
      askpass: undefined,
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

  it("gives the coding session the Docker socket", () => {
    const spec = specFor({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });

    expect(spec.dockerSocket).toBe(true);
  });
});
