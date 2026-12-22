import { err } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { type ExecOptions, execFailureError } from "../../sandbox/index.js";
import { expectOk } from "../../test/assertions.js";
import {
  fakeExecHandle,
  lifecycleExec,
  SETTLED_EXEC_FAILURES,
} from "../../test/coding-fixtures.js";
import {
  combine,
  looksLikeAuthFailure,
  looksLikeBranchConflict,
  runGit,
  runSignalledGit,
} from "./container-git.js";

const ENV = Object.freeze({
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "safe.directory",
  GIT_CONFIG_VALUE_0: "/workspace",
});
const OPTS = { workingDir: "/workspace", env: ENV, timeoutMs: 60_000, idleTimeoutMs: 30_000 };

function container(result: Parameters<typeof fakeExecHandle>[0]) {
  return {
    execStreaming: vi.fn(async (_cmd: readonly string[], _opts?: ExecOptions) =>
      fakeExecHandle(result),
    ),
  };
}

describe("runGit", () => {
  it("switches git's background maintenance off on the argv, leaving the caller's env as it is", async () => {
    const c = container({ stdout: "out", stderr: "warn", exitCode: 3 });

    expect(await runGit(c, ["status"], OPTS)).toEqual({
      exitCode: 3,
      stdout: "out",
      stderr: "warn",
    });
    expect(c.execStreaming).toHaveBeenCalledWith(
      ["git", "-c", "maintenance.auto=false", "-c", "gc.auto=0", "status"],
      OPTS,
    );
  });

  it("throws a transport failure without leaving a stream reader's rejection unhandled", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const transportError = new Error("hijacked socket reset");
      await expect(runGit(container({ transportError }), ["status"], OPTS)).rejects.toBe(
        transportError,
      );
      // Node reports an unhandled rejection once the microtask queue drains.
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

describe("runSignalledGit", () => {
  it("returns the capture when its signal never aborts", async () => {
    const run = await runSignalledGit(
      container({ stderr: "fatal: unable to access\n", exitCode: 128 }),
      ["push"],
      OPTS,
      new AbortController().signal,
    );

    expect(expectOk(run)).toEqual({
      exitCode: 128,
      stdout: "",
      stderr: "fatal: unable to access\n",
    });
  });

  it.each(["before the start", "mid-command"])("is aborted by an abort %s", async (when) => {
    const controller = new AbortController();
    if (when === "before the start") controller.abort();
    const c = {
      execStreaming: vi.fn(async (_cmd: readonly string[], opts?: ExecOptions) =>
        lifecycleExec(opts ?? {}, { stdout: "", exit: "never" }),
      ),
    };

    const run = runSignalledGit(c, ["push"], OPTS, controller.signal);
    await vi.waitFor(() => expect(c.execStreaming).toHaveBeenCalled());
    controller.abort();

    expect(await run).toEqual(err({ kind: "aborted" }));
  });

  it.each(SETTLED_EXEC_FAILURES)(
    "a command settled $kind before a late abort keeps its failure",
    async (failure) => {
      const controller = new AbortController();
      const execStreaming = vi.fn(async () => {
        const handle = fakeExecHandle({ exited: Promise.resolve(err(failure)) });
        controller.abort();
        return handle;
      });

      await expect(
        runSignalledGit({ execStreaming }, ["push"], OPTS, controller.signal),
      ).rejects.toThrow(execFailureError(failure).message);
    },
  );

  it.each([true, false])(
    "rethrows a start that fails with anything but a disposal (aborted: %s)",
    async (abort) => {
      const controller = new AbortController();
      const unreachable = new Error("docker daemon unreachable");
      const execStreaming = vi.fn(async () => {
        if (abort) controller.abort();
        throw unreachable;
      });

      await expect(
        runSignalledGit({ execStreaming }, ["push"], OPTS, controller.signal),
      ).rejects.toBe(unreachable);
    },
  );
});

describe("combine", () => {
  const failed = (stderr: string) => combine({ exitCode: 1, stdout: "", stderr });
  const MARKER = "[cogmo: output truncated to last 8 KiB]\n";

  it("joins both streams", () => {
    expect(combine({ exitCode: 0, stdout: "out\n", stderr: "err\n" })).toBe("out\nerr");
  });

  it("keeps the last 8 KiB of longer output, under a marker", () => {
    const tail = "trailing diagnostic line\n".repeat(700);

    expect(failed(`fatal: the start\n${tail}`)).toBe(`${MARKER}${tail.slice(-8 * 1024)}`);
  });

  it("redacts URL credentials and access tokens, one the cut runs through included", () => {
    const pat = `ghp_${"a1".repeat(18)}`;
    expect(failed(`fatal: 'https://x-access-token:${pat}@github.com/o/r.git/'\nT_${pat}`)).toBe(
      "fatal: 'https://REDACTED@github.com/o/r.git/'\nT_ghp_REDACTED",
    );

    // The kept tail starts 10 characters into the token.
    const cut = failed(
      `${"x".repeat(1024)}\n${pat}\n${"y".repeat(8 * 1024 - (pat.length - 10) - 1)}`,
    );
    expect(cut).toContain(MARKER);
    expect(cut).not.toContain(pat.slice(10));
  });
});

describe("reading a refused push", () => {
  const refused = "error: failed to push some refs to 'https://example.com/r.git'";

  it.each([
    [` ! [rejected] x -> x (non-fast-forward)\n${refused}`, true],
    [` ! [rejected] x -> x (fetch first)\n${refused}`, true],
    [
      ` ! [remote rejected] x -> x (cannot lock ref 'refs/heads/x': is at a but expected b)\n${refused}`,
      true,
    ],
    [
      ` ! [remote rejected] x -> x (cannot lock ref 'refs/heads/x': Unable to create 'x.lock')\n${refused}`,
      false,
    ],
    [` ! [remote rejected] x -> x (pre-receive hook declined)\n${refused}`, false],
    ["fatal: Could not resolve host", false],
  ])("reads a ref conflict only where the branch moved: %s", (output, conflict) => {
    expect(looksLikeBranchConflict(output)).toBe(conflict);
  });

  it.each([
    ["fatal: Authentication failed for 'https://example.com/r.git/'", true],
    ["The requested URL returned error: 403", true],
    [" ! [rejected] cogmo/x403y -> cogmo/x403y (non-fast-forward)", false],
  ])("reads an authentication failure: %s", (output, auth) => {
    expect(looksLikeAuthFailure(output)).toBe(auth);
  });
});
