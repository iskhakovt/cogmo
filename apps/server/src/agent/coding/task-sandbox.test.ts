import { describe, expect, it } from "vitest";
import type { SandboxCapabilities } from "../../sandbox/index.js";
import { buildWorktreeSpec, taskSessionSpec } from "./task-sandbox.js";
import type { WorktreeAssignment } from "./types.js";

const TASK_ID = "019d0000-0000-7000-8000-000000000abc";

describe("buildWorktreeSpec", () => {
  it("returns the host-path spec of a host-path assignment", () => {
    const spec = buildWorktreeSpec({
      type: "host-path",
      branch: "cogmo/abc12345",
      worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
    });
    expect(spec).toEqual({ type: "host-path", hostPath: "/srv/cogmo/worktrees/cogmo/abc12345" });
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

  function specFor(
    assignment: WorktreeAssignment,
    siblingContainers: SandboxCapabilities["siblingContainers"],
  ) {
    const capabilities: SandboxCapabilities = {
      siblingContainers,
      hostBindMount: true,
      customImage: true,
      volumes: "docker",
      workingTreeTransport: "bind-mount",
      depsCacheSharing: "shared-volume",
      noNetworkSessions: true,
    };
    return taskSessionSpec({
      sandbox: { capabilities },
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
    const spec = specFor(
      {
        type: "host-path",
        branch: "cogmo/abc12345",
        worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
        baseSha: BASE_SHA,
      },
      "host-proxy",
    );

    expect(spec.env).toEqual({
      ...AUTH_ENV,
      COGMO_VERIFY_BASE: BASE_SHA,
      TESTCONTAINERS_RYUK_DISABLED: "true",
    });
  });

  it("sets no COGMO_VERIFY_BASE for an assignment saved before the base was recorded", () => {
    const spec = specFor(
      {
        type: "host-path",
        branch: "cogmo/abc12345",
        worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
      },
      "host-proxy",
    );

    expect(spec.env).toEqual({ ...AUTH_ENV, TESTCONTAINERS_RYUK_DISABLED: "true" });
  });

  it("leaves testcontainers' Ryuk on where sibling containers are the sandbox's own", () => {
    const spec = specFor(
      {
        type: "host-path",
        branch: "cogmo/abc12345",
        worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
      },
      "sandbox-internal",
    );

    expect(spec.env).toEqual(AUTH_ENV);
  });

  it("gives the coding session the Docker socket", () => {
    const spec = specFor(
      {
        type: "host-path",
        branch: "cogmo/abc12345",
        worktreePath: "/srv/cogmo/worktrees/cogmo/abc12345",
      },
      "host-proxy",
    );

    expect(spec.dockerSocket).toBe(true);
  });
});
