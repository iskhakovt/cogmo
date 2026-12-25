import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGit, withGitAskpass } from "./git-askpass.js";

describe("withGitAskpass", () => {
  it("invokes fn with a helper that prints the PAT to stdout", async () => {
    const captured: string[] = [];
    await withGitAskpass("ghp_secret_xxx", async (env) => {
      const cmd = `${env.GIT_ASKPASS} 'Password'`;
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
      captured.push(r.stdout);
    });
    expect(captured[0]).toBe("ghp_secret_xxx");
  });

  it("removes the helper directory after fn resolves", async () => {
    let helperDir = "";
    await withGitAskpass("pat", async (env) => {
      helperDir = env.GIT_ASKPASS.replace(/\/askpass\.sh$/, "");
      expect(existsSync(env.GIT_ASKPASS)).toBe(true);
    });
    expect(existsSync(helperDir)).toBe(false);
  });

  it("removes the helper directory even when fn throws", async () => {
    let helperDir = "";
    await expect(
      withGitAskpass("pat", async (env) => {
        helperDir = env.GIT_ASKPASS.replace(/\/askpass\.sh$/, "");
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(existsSync(helperDir)).toBe(false);
  });

  it("creates the helper script with mode 0700 and the secret file with mode 0600", async () => {
    await withGitAskpass("pat", async (env) => {
      const helperMode = statSync(env.GIT_ASKPASS).mode & 0o777;
      const secretPath = env.GIT_ASKPASS.replace(/askpass\.sh$/, "pat");
      const secretMode = statSync(secretPath).mode & 0o777;
      expect(helperMode).toBe(0o700);
      expect(secretMode).toBe(0o600);
    });
  });

  it("survives a PAT containing single quotes (shell-quoting)", async () => {
    let captured = "";
    await withGitAskpass("ghp_with's quotes", async (env) => {
      const { spawnSync } = await import("node:child_process");
      const r = spawnSync("/bin/sh", ["-c", env.GIT_ASKPASS], { encoding: "utf8" });
      captured = r.stdout;
    });
    expect(captured).toBe("ghp_with's quotes");
  });
});

/**
 * A temp directory the suite removes afterwards.
 *
 * The cases below init real repos, so without this every run leaves a
 * directory and its `.git` tree behind under `tmpdir()`, on developer machines
 * and CI runners alike.
 */
const tempDirs: string[] = [];

function tempRepoDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

describe("runGit", () => {
  it("runs `git --version` successfully and returns stdout", async () => {
    await withGitAskpass("dummy", async (env) => {
      const { stdout } = await runGit(["--version"], env);
      expect(stdout).toMatch(/^git version /);
    });
  });

  it("rejects with a descriptive message on non-zero exit", async () => {
    await withGitAskpass("dummy", async (env) => {
      await expect(runGit(["nonexistent-subcommand"], env)).rejects.toThrow(/exited with code/);
    });
  });

  it("passes opts.cwd through to the spawned process", async () => {
    const dir = tempRepoDir("cogmo-runGit-test-");
    await withGitAskpass("dummy", async (env) => {
      // `git init` inside an empty dir should succeed and create .git
      await runGit(["init", "--quiet"], env, { cwd: dir });
      expect(existsSync(join(dir, ".git"))).toBe(true);
      // sanity: read HEAD
      const head = readFileSync(join(dir, ".git", "HEAD"), "utf8");
      expect(head).toMatch(/^ref: /);
    });
  });

  it("ends a transport helper that ignores SIGTERM once a detached call aborts", async () => {
    const dir = tempRepoDir("cogmo-runGit-abort-");
    const pidFile = join(dir, "pid");
    const ssh = join(dir, "ssh.sh");
    writeFileSync(
      ssh,
      `#!/bin/sh\ntrap "" TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 0.1; done\n`,
      { mode: 0o700 },
    );
    const abort = new AbortController();
    const running = runGit(["ls-remote", "ssh://git.example/o/r.git"], undefined, {
      signal: abort.signal,
      detached: true,
      env: { GIT_SSH_COMMAND: ssh },
    });
    const settled = expect(running).rejects.toThrow(/abort/i);
    const pid = await vi.waitFor(() => {
      const written = Number(readFileSync(pidFile, "utf8"));
      expect(written).toBeGreaterThan(0);
      return written;
    });

    abort.abort();

    await settled;
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow("ESRCH"), 10_000);
  });

  it("sends no SIGKILL to a group that SIGTERM ended", async () => {
    const dir = tempRepoDir("cogmo-runGit-abort-");
    const started = join(dir, "started");
    const abort = new AbortController();
    const running = runGit(["ls-remote", "ssh://git.example/o/r.git"], undefined, {
      signal: abort.signal,
      detached: true,
      env: { GIT_SSH_COMMAND: `touch "${started}"; exec sleep 30; :` },
    });
    const settled = expect(running).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(existsSync(started)).toBe(true));
    const kill = vi.spyOn(process, "kill");

    try {
      abort.abort();
      await settled;
      await new Promise((resolve) => setTimeout(resolve, 2_500));

      expect(kill).toHaveBeenCalledWith(expect.any(Number), "SIGTERM");
      expect(kill).not.toHaveBeenCalledWith(expect.any(Number), "SIGKILL");
    } finally {
      kill.mockRestore();
    }
  });

  it("passes opts.env through, so a caller can set git config for one call", async () => {
    // This helper deliberately leaves background maintenance alone, because
    // nearly every caller operates on a repo that outlives the command and
    // wants it packed. The one caller that must suppress it — teardown, whose
    // tree is deleted moments later — does so per call through `opts.env`, so
    // that passthrough is load-bearing rather than incidental.
    // A key nothing else sets. `gc.auto` would be the obvious choice and is
    // the wrong one: vitest.config.ts injects it into every tier to keep git's
    // background maintenance away from fixture trees, so the control case
    // would read that value and prove nothing about this argument.
    const dir = tempRepoDir("cogmo-runGit-env-");
    await runGit(["init", "--quiet"], undefined, { cwd: dir });

    const inherited = Number(process.env.GIT_CONFIG_COUNT ?? "0");
    const { stdout } = await runGit(["config", "--get", "cogmo.probe"], undefined, {
      cwd: dir,
      env: {
        ...process.env,
        GIT_CONFIG_COUNT: String(inherited + 1),
        [`GIT_CONFIG_KEY_${inherited}`]: "cogmo.probe",
        [`GIT_CONFIG_VALUE_${inherited}`]: "reached",
      },
    });
    expect(stdout.trim()).toBe("reached");

    // Without it, `--get` on an unset key exits non-zero: the value above came
    // from this argument, not from whatever the process already carries.
    await expect(
      runGit(["config", "--get", "cogmo.probe"], undefined, { cwd: dir }),
    ).rejects.toThrow(/exited with code/);
  });
});
