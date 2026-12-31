import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ExecOptions, ExecStreamingHandle, SandboxSession } from "../../sandbox/index.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import { fakeExecHandle } from "../../test/coding-fixtures.js";
import { hostSession } from "../../test/host-session.js";
import { runWipCommit, runWipPush } from "./commit-push.js";

interface FakeExecResult {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  /** The transport fails: both streams fail with this error, and so does the exec. */
  transportError?: Error;
}

function fakeExec(result: FakeExecResult): ExecStreamingHandle {
  return fakeExecHandle({ ...result, dispose: vi.fn(async () => {}) });
}

interface RecordedCall {
  args: ReadonlyArray<string>;
  workingDir?: string | undefined;
  env?: Readonly<Record<string, string>> | undefined;
}

/**
 * Build a container whose `exec` returns scripted results in order. Each
 * `script` entry maps a `git <subcommand>` (the second arg) to a result.
 * If a sub-command isn't in the script, the test fails.
 */
function fakeContainer(script: Record<string, FakeExecResult | FakeExecResult[]>) {
  const calls: RecordedCall[] = [];
  const cursors: Record<string, number> = {};

  const execStreaming = vi.fn(async (cmd: ReadonlyArray<string>, opts?: ExecOptions) => {
    calls.push({ args: cmd, workingDir: opts?.workingDir, env: opts?.env });
    if (cmd[0] !== "git") {
      throw new Error(`unexpected exec: ${cmd.join(" ")}`);
    }
    // Choose by the first non-`-c` token (the actual git sub-command).
    const sub = cmd.slice(1).find((a) => !a.startsWith("-c") && a !== "git" && !isFlagValue(a));
    if (sub === undefined) {
      throw new Error(`could not parse subcommand from: ${cmd.join(" ")}`);
    }
    const entry = script[sub];
    if (!entry) {
      throw new Error(`no scripted result for git subcommand: ${sub}`);
    }
    if (Array.isArray(entry)) {
      const idx = cursors[sub] ?? 0;
      cursors[sub] = idx + 1;
      const result = entry[idx];
      if (!result) throw new Error(`script for ${sub} exhausted (index ${idx})`);
      return fakeExec(result);
    }
    return fakeExec(entry);
  });

  return {
    container: { execStreaming } as unknown as Pick<SandboxSession, "execStreaming">,
    calls,
  };
}

function isFlagValue(s: string): boolean {
  // `-c key=value` produces a "key=value" token after `-c`. Heuristic for
  // the tests' parser: anything containing `=` but not `--` is a config
  // value rather than a subcommand. `commit -S -m` is fine because `-S`
  // and `-m` start with `-`.
  return s.includes("=") || s.startsWith("-");
}

const askpassEnv = Object.freeze({
  GIT_ASKPASS: "/tmp/cogmo-askpass/helper",
  GIT_TERMINAL_PROMPT: "0",
});

describe("the WIP salvage against a real clone", () => {
  const execFileP = promisify(execFile);
  const branch = "cogmo/abc12345";
  const taskId = "019d0000-0000-7000-8000-000000000001";
  const wipRef = `refs/cogmo-wip/${taskId}`;
  // A local remote takes no credential; the env only marks the push as the
  // one exec that gets one.
  const env = Object.freeze({ GIT_TERMINAL_PROMPT: "0" });
  let dir: string;
  let bare: string;
  let clone: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cogmo-wip-salvage-"));
    bare = join(dir, "bare.git");
    clone = join(dir, "clone");
    await execFileP("git", ["init", "--bare", bare]);
    await execFileP("git", ["init", "--initial-branch=main", clone]);
    writeFileSync(join(clone, "README.md"), "hello\n");
    await execFileP("git", ["-C", clone, "add", "."]);
    await execFileP("git", [
      "-C",
      clone,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "init",
    ]);
    await execFileP("git", ["-C", clone, "checkout", "-b", branch]);
    await execFileP("git", ["-C", clone, "remote", "add", "origin", bare]);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function commit(publishedTreeSha: string | null = null) {
    return runWipCommit({
      container: hostSession({ "/workspace": clone }),
      worktreeDir: "/workspace",
      taskId,
      publishedTreeSha,
    });
  }

  function push(sha: string) {
    return runWipPush({
      container: hostSession({ "/workspace": clone }),
      worktreeDir: "/workspace",
      scratchGitDir: join(dir, "scratch.git"),
      remoteUrl: bare,
      taskId,
      sha,
      askpassEnv: env,
    });
  }

  async function remoteRef(ref: string): Promise<string | null> {
    try {
      const { stdout } = await execFileP("git", ["--git-dir", bare, "rev-parse", "--verify", ref]);
      return stdout.trim();
    } catch {
      return null;
    }
  }

  async function head(): Promise<string> {
    const { stdout } = await execFileP("git", ["-C", clone, "rev-parse", "HEAD"]);
    return stdout.trim();
  }

  it("commits a dirty tree as wip, then pushes it to the per-task ref", async () => {
    writeFileSync(join(clone, "in-progress.ts"), "// claude was here\n");

    const committed = await commit();
    assertKind(committed, "needs_push");
    expect(committed.sha).toBe(await head());
    const pushed = await push(committed.sha);

    expect(pushed).toEqual({ kind: "pushed", wipRef, sha: committed.sha });
    expect(await remoteRef(wipRef)).toBe(committed.sha);
    const { stdout } = await execFileP("git", [
      "--git-dir",
      bare,
      "log",
      "-1",
      "--format=%s",
      wipRef,
    ]);
    expect(stdout.trim()).toBe(`wip: ${taskId}`);
  });

  it("reports a clean tree whose branch the remote-tracking ref already records", async () => {
    await execFileP("git", ["-C", clone, "push", "origin", branch]);

    expect(await commit()).toEqual({ kind: "clean" });
  });

  it("reports a tree equal to the published commit's as clean, whatever HEAD's history", async () => {
    writeFileSync(join(clone, "done.ts"), "// published\n");
    assertKind(await commit(), "needs_push");
    const { stdout } = await execFileP("git", ["-C", clone, "rev-parse", "HEAD^{tree}"]);
    const published = stdout.trim();

    expect(await commit(published)).toEqual({ kind: "clean" });
    writeFileSync(join(clone, "after.ts"), "// not published\n");
    assertKind(await commit(published), "needs_push");
  });

  it("commits an untracked file the tree's config hides, after a publish of the rest", async () => {
    const { stdout } = await execFileP("git", ["-C", clone, "rev-parse", "HEAD^{tree}"]);
    await execFileP("git", ["-C", clone, "config", "status.showUntrackedFiles", "no"]);
    writeFileSync(join(clone, "late.ts"), "");

    assertKind(await commit(stdout.trim()), "needs_push");
  });

  it("reports a never-pushed branch cut from a pushed tip as clean", async () => {
    // The plan-failure shape: the task branch exists only locally, at the
    // tip the clone came with, so nothing on it is missing from the remote.
    await execFileP("git", ["-C", clone, "push", "origin", "main"]);

    expect(await commit()).toEqual({ kind: "clean" });
  });

  it("reports a clean tree with commits no remote-tracking ref holds as needing a push, without a commit", async () => {
    const before = await head();

    expect(await commit()).toEqual({ kind: "needs_push", sha: before });
    expect(await head()).toBe(before);
  });

  it("lands the same commit on the same ref when re-run after a push", async () => {
    writeFileSync(join(clone, "in-progress.ts"), "// claude was here\n");
    const first = await commit();
    assertKind(first, "needs_push");
    await push(first.sha);

    const second = await commit();
    assertKind(second, "needs_push");
    expect(second.sha).toBe(first.sha);
    expect(await push(second.sha)).toEqual({ kind: "pushed", wipRef, sha: first.sha });
  });

  it("keeps a version that was staged and then edited again, as a commit of its own", async () => {
    const execGit = (...args: string[]) => execFileP("git", ["-C", clone, ...args]);
    writeFileSync(join(clone, "README.md"), "staged\n");
    await execGit("add", "README.md");
    writeFileSync(join(clone, "README.md"), "edited since\n");

    const committed = await commit();

    assertKind(committed, "needs_push");
    expect((await execGit("show", "HEAD:README.md")).stdout).toBe("edited since\n");
    expect((await execGit("show", "HEAD~1:README.md")).stdout).toBe("staged\n");
  });

  it("leaves the index as it is when a merge beside a staged version is unresolved", async () => {
    const execGit = (...args: string[]) =>
      execFileP("git", ["-C", clone, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
    const base = (await execGit("rev-parse", "HEAD")).stdout.trim();
    writeFileSync(join(clone, "README.md"), "theirs\n");
    await execGit("commit", "--quiet", "-am", "theirs");
    const theirs = (await execGit("rev-parse", "HEAD")).stdout.trim();
    await execGit("reset", "--quiet", "--hard", base);
    writeFileSync(join(clone, "README.md"), "ours\n");
    await execGit("commit", "--quiet", "-am", "ours");
    await execGit("merge", theirs).catch(() => undefined);
    writeFileSync(join(clone, "notes.md"), "staged\n");
    await execGit("add", "notes.md");
    writeFileSync(join(clone, "notes.md"), "edited since\n");
    const before = (await execGit("ls-files", "--stage")).stdout;

    assertKind(await commit(), "failed");
    expect((await execGit("ls-files", "--stage")).stdout).toBe(before);
    expect((await execGit("show", ":notes.md")).stdout).toBe("staged\n");
  });

  it("runs none of the tree's hooks or its fsmonitor", async () => {
    const marker = join(dir, "ran");
    const hook = `#!/bin/sh\necho "$0" >> '${marker}'\nexit 0\n`;
    for (const name of [
      "pre-commit",
      "prepare-commit-msg",
      "commit-msg",
      "post-commit",
      "pre-push",
    ]) {
      writeFileSync(join(clone, ".git", "hooks", name), hook, { mode: 0o755 });
    }
    writeFileSync(join(dir, "fsmonitor"), hook, { mode: 0o755 });
    await execFileP("git", ["-C", clone, "config", "core.fsmonitor", join(dir, "fsmonitor")]);
    writeFileSync(join(clone, "in-progress.ts"), "// claude was here\n");

    const committed = await commit();
    assertKind(committed, "needs_push");
    assertKind(await push(committed.sha), "pushed");

    expect(existsSync(marker)).toBe(false);
  });

  it("pushes to the given URL whatever the tree's remotes and rewrites say", async () => {
    await execFileP("git", ["-C", clone, "remote", "set-url", "origin", join(dir, "missing.git")]);
    await execFileP("git", [
      "-C",
      clone,
      "config",
      `url.${join(dir, "elsewhere.git")}.insteadOf`,
      bare,
    ]);
    const committed = await commit();
    assertKind(committed, "needs_push");

    expect(await push(committed.sha)).toEqual({ kind: "pushed", wipRef, sha: committed.sha });
    expect(await remoteRef(wipRef)).toBe(committed.sha);
  });

  it("pushes a shallow clone's commit to a remote that holds its boundary", async () => {
    await execFileP("git", ["-C", clone, "push", "--quiet", "origin", branch]);
    rmSync(clone, { recursive: true });
    await execFileP("git", [
      "clone",
      "--quiet",
      "--depth=1",
      `--branch=${branch}`,
      `file://${bare}`,
      clone,
    ]);
    writeFileSync(join(clone, "new.txt"), "x\n");
    const committed = await commit();
    assertKind(committed, "needs_push");

    expect(await push(committed.sha)).toEqual({ kind: "pushed", wipRef, sha: committed.sha });
    expect(await remoteRef(wipRef)).toBe(committed.sha);
  });

  it("refuses to push a HEAD other than the one committed", async () => {
    const result = await push("0123456789012345678901234567890123456789");

    assertKind(result, "failed");
    expect(result.stage).toBe("fetch");
    expect(result.output).toMatch(/HEAD moved/);
    expect(await remoteRef(wipRef)).toBeNull();
  });

  it("reports the failing stage when the push is refused", async () => {
    const result = await runWipPush({
      container: hostSession({ "/workspace": clone }),
      worktreeDir: "/workspace",
      scratchGitDir: join(dir, "scratch.git"),
      remoteUrl: join(dir, "missing.git"),
      taskId,
      sha: await head(),
      askpassEnv: env,
    });

    assertKind(result, "failed");
    expect(result.stage).toBe("push");
    expect(result.output).toMatch(/missing\.git/);
  });

  it("never lazy-fetches in the tree, whatever the tree's promisor and ssh settings", async () => {
    // A tree posing as a partial clone, HEAD on a commit whose blob is gone:
    // an upload-pack that lazy-fetches runs the tree's `core.sshCommand` to
    // fetch it, while the PAT is readable. `GIT_NO_LAZY_FETCH=0` in the
    // ambient env stands in for a git that lazy-fetches by default.
    writeFileSync(join(clone, "secret.txt"), "gone\n");
    await execFileP("git", ["-C", clone, "add", "secret.txt"]);
    await execFileP("git", [
      "-C",
      clone,
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "add",
    ]);
    const { stdout: blob } = await execFileP("git", ["-C", clone, "rev-parse", "HEAD:secret.txt"]);
    const id = blob.trim();
    rmSync(join(clone, ".git", "objects", id.slice(0, 2), id.slice(2)));
    const marker = join(dir, "ssh-ran");
    writeFileSync(join(dir, "ssh"), `#!/bin/sh\necho "$@" >> '${marker}'\nexit 1\n`, {
      mode: 0o755,
    });
    for (const [key, value] of [
      ["core.repositoryformatversion", "1"],
      ["extensions.partialClone", "promisor"],
      ["remote.promisor.url", "ssh://example.invalid/x.git"],
      ["remote.promisor.promisor", "true"],
      ["core.sshCommand", join(dir, "ssh")],
      // A per-protocol allow in the tree outranks a bare `protocol.allow`.
      ["protocol.ssh.allow", "always"],
    ] as const) {
      await execFileP("git", ["-C", clone, "config", key, value]);
    }
    vi.stubEnv("GIT_NO_LAZY_FETCH", "0");
    try {
      const result = await push(await head());

      assertKind(result, "failed");
      expect(result.stage).toBe("fetch");
      expect(existsSync(marker)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("runWipPush", () => {
  it("reports a failed scratch-repo init", async () => {
    const { container, calls } = fakeContainer({
      init: { exitCode: 1, stderr: "fatal: cannot mkdir /tmp/cogmo-wip.git\n" },
    });

    const result = await runWipPush({
      container,
      worktreeDir: "/workspace",
      scratchGitDir: "/tmp/cogmo-wip.git",
      remoteUrl: "https://github.com/user/cogmo.git",
      taskId: "t",
      sha: "deadbeef",
      askpassEnv,
    });

    expect(result).toEqual({
      kind: "failed",
      stage: "init",
      output: expect.stringContaining("cannot mkdir"),
    });
    expect(calls).toHaveLength(1);
  });

  it("reports a failed fetch from the tree, and pushes nothing", async () => {
    const { container, calls } = fakeContainer({
      init: {},
      fetch: { exitCode: 128, stderr: "fatal: protocol error: bad pack header\n" },
    });

    const result = await runWipPush({
      container,
      worktreeDir: "/workspace",
      scratchGitDir: "/tmp/cogmo-wip.git",
      remoteUrl: "https://github.com/user/cogmo.git",
      taskId: "t",
      sha: "deadbeef",
      askpassEnv,
    });

    expect(result).toEqual({
      kind: "failed",
      stage: "fetch",
      output: expect.stringContaining("bad pack header"),
    });
    expect(calls.map((c) => c.args.includes("push"))).toEqual([false, false]);
  });

  it("gives the askpass env to the push alone, and every exec the salvage config", async () => {
    const { container, calls } = fakeContainer({
      init: {},
      fetch: {},
      "rev-parse": { stdout: "deadbeef\n" },
      push: {},
    });

    await runWipPush({
      container,
      worktreeDir: "/workspace",
      scratchGitDir: "/tmp/cogmo-wip.git",
      remoteUrl: "https://github.com/user/cogmo.git",
      taskId: "t",
      sha: "deadbeef",
      askpassEnv,
    });

    expect(calls).toHaveLength(4);
    for (const call of calls) {
      expect(call.args).toEqual(
        expect.arrayContaining([
          "maintenance.auto=false",
          "core.hooksPath=/dev/null",
          "core.fsmonitor=false",
          "credential.helper=",
          "--git-dir=/tmp/cogmo-wip.git",
        ]),
      );
      const isPush = call.args.includes("push");
      expect(call.env?.GIT_ASKPASS).toBe(isPush ? askpassEnv.GIT_ASKPASS : undefined);
    }
    const fetch = expectDefined(
      calls.find((c) => c.args.includes("fetch")),
      "fetch exec",
    );
    expect(fetch.env).toEqual({ GIT_NO_LAZY_FETCH: "1" });
    expect(fetch.args).toEqual(
      expect.arrayContaining([
        "--no-recurse-submodules",
        "--upload-pack=env GIT_NO_LAZY_FETCH=1 git -c protocol.allow=never -c protocol.ext.allow=never -c protocol.fd.allow=never -c protocol.file.allow=never -c protocol.git.allow=never -c protocol.http.allow=never -c protocol.https.allow=never -c protocol.ssh.allow=never -c protocol.ftp.allow=never -c protocol.ftps.allow=never -c uploadpack.allowAnySHA1InWant=true upload-pack",
      ]),
    );
  });
});
