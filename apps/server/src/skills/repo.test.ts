import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type {
  CodingRepoRow,
  CodingStore,
  RepoVerifySettings,
} from "../agent/coding/store/index.js";
import type { Transactor } from "../db/index.js";
import {
  bootstrapSkillsRepo,
  ensureSkillsCodingRepo,
  PRE_RECEIVE_HOOK_CONTENT,
  SKILLS_CODING_REPO_NAME,
} from "./repo.js";
import { SKILLS_INSTALL_COMMAND, SKILLS_VERIFY_COMMAND } from "./toolchain.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile), rename: vi.fn(actual.rename) };
});

const execFileP = promisify(execFile);

let workDir: string;

beforeEach(async () => {
  workDir = await mkdtemp(join(tmpdir(), "skills-repo-test-"));
});

afterEach(async () => {
  vi.mocked(writeFile).mockReset();
  vi.mocked(rename).mockReset();
  await rm(workDir, { recursive: true, force: true });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", ["-C", cwd, ...args], {
    env: {
      ...process.env,
      // Force a hermetic identity so commits don't depend on the machine's git config.
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  return stdout;
}

async function gitFails(
  cwd: string,
  ...args: string[]
): Promise<{ stdout: string; stderr: string }> {
  try {
    await execFileP("git", ["-C", cwd, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    throw new Error("expected git command to fail");
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    return { stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

/** The installed `pre-receive` hook plus any temp files left beside it; git's `.sample` excluded. */
async function preReceiveEntries(repoPath: string): Promise<string[]> {
  const entries = await readdir(join(repoPath, "hooks"));
  return entries.filter((e) => e.startsWith("pre-receive") && !e.endsWith(".sample")).sort();
}

async function setupClone(bareRepo: string, cloneDir: string): Promise<void> {
  await execFileP("git", ["clone", bareRepo, cloneDir]);
  // Make a real commit on `main` so we have something to push.
  await execFileP("bash", [
    "-c",
    `cd "${cloneDir}" && \
       git checkout -b main && \
       echo hello > file.txt && \
       git add file.txt && \
       GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com \
       GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
       git commit -m initial`,
  ]);
}

describe("bootstrapSkillsRepo", () => {
  it("initializes a bare repo on first call and reports initialized: true", async () => {
    const repoPath = join(workDir, "skills");
    const result = await bootstrapSkillsRepo({ path: repoPath });
    expect(result.initialized).toBe(true);
    expect(result.path).toBe(repoPath);
    expect(existsSync(join(repoPath, "HEAD"))).toBe(true);
    // Bare repo has no working tree directory.
    expect(existsSync(join(repoPath, ".git"))).toBe(false);
  });

  it("is idempotent — second call reports initialized: false", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const second = await bootstrapSkillsRepo({ path: repoPath });
    expect(second.initialized).toBe(false);
  });

  it("pins HEAD to refs/heads/main on first init", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const head = (await git(repoPath, "symbolic-ref", "HEAD")).trim();
    expect(head).toBe("refs/heads/main");
  });

  it("converges HEAD to main on an existing repo whose HEAD pointed at master", async () => {
    const repoPath = join(workDir, "skills");
    // Simulate a deployment seeded by an older bootstrap (or older git) that
    // left HEAD on `master`. `git init --bare` with init.defaultBranch unset
    // matches the legacy state we need to recover from.
    await execFileP("git", ["init", "--bare", "--initial-branch=master", repoPath]);
    expect((await git(repoPath, "symbolic-ref", "HEAD")).trim()).toBe("refs/heads/master");
    await bootstrapSkillsRepo({ path: repoPath });
    expect((await git(repoPath, "symbolic-ref", "HEAD")).trim()).toBe("refs/heads/main");
  });

  it("installs the pre-receive hook with mode 0755 and matching content", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const hookPath = join(repoPath, "hooks", "pre-receive");
    const content = await readFile(hookPath, "utf8");
    expect(content).toBe(PRE_RECEIVE_HOOK_CONTENT);
    const st = await stat(hookPath);
    // Mode bits: world-readable + owner-executable (0o755).
    expect(st.mode & 0o777).toBe(0o755);
  });

  it("rewrites the hook on every call (Cogmo-managed file)", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const hookPath = join(repoPath, "hooks", "pre-receive");

    // Operator manually modifies the hook (e.g. tries to disable it).
    await execFileP("bash", ["-c", `echo '#!/bin/sh\nexit 0' > "${hookPath}"`]);
    expect(await readFile(hookPath, "utf8")).not.toBe(PRE_RECEIVE_HOOK_CONTENT);

    await bootstrapSkillsRepo({ path: repoPath });
    expect(await readFile(hookPath, "utf8")).toBe(PRE_RECEIVE_HOOK_CONTENT);
  });

  it("rejects a direct push to main", async () => {
    const repoPath = join(workDir, "skills");
    const cloneDir = join(workDir, "clone");
    await bootstrapSkillsRepo({ path: repoPath });
    await setupClone(repoPath, cloneDir);

    const { stderr } = await gitFails(cloneDir, "push", "origin", "main:main");
    expect(stderr).toContain("Direct pushes to main are not allowed");
  });

  it("accepts a push to a feature branch", async () => {
    const repoPath = join(workDir, "skills");
    const cloneDir = join(workDir, "clone");
    await bootstrapSkillsRepo({ path: repoPath });
    await setupClone(repoPath, cloneDir);

    await git(cloneDir, "push", "origin", "main:refs/heads/feature/x");
    // Verify the ref landed.
    const refs = await git(repoPath, "for-each-ref", "--format=%(refname)");
    expect(refs).toContain("refs/heads/feature/x");
  });

  it("reinstalls the hook if it was deleted between boots", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const hookPath = join(repoPath, "hooks", "pre-receive");
    await unlink(hookPath);
    expect(existsSync(hookPath)).toBe(false);
    await bootstrapSkillsRepo({ path: repoPath });
    expect(existsSync(hookPath)).toBe(true);
    expect(await readFile(hookPath, "utf8")).toBe(PRE_RECEIVE_HOOK_CONTENT);
  });

  it("fixes the hook mode if it was downgraded to 0644", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const hookPath = join(repoPath, "hooks", "pre-receive");
    await chmod(hookPath, 0o644);
    expect((await stat(hookPath)).mode & 0o777).toBe(0o644);
    await bootstrapSkillsRepo({ path: repoPath });
    expect((await stat(hookPath)).mode & 0o777).toBe(0o755);
  });

  it("installs the hook from two concurrent calls on one path", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });

    // Each call waits after writing its temp file until the other has written
    // too, so both reach chmod + rename with both writes on disk.
    const { writeFile: realWriteFile } =
      await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const { promise: bothWritten, resolve } = Promise.withResolvers<void>();
    let written = 0;
    const gated: typeof realWriteFile = async (...args) => {
      await realWriteFile(...args);
      written += 1;
      if (written === 2) resolve();
      await bothWritten;
    };
    vi.mocked(writeFile).mockImplementationOnce(gated).mockImplementationOnce(gated);

    await Promise.all([
      bootstrapSkillsRepo({ path: repoPath }),
      bootstrapSkillsRepo({ path: repoPath }),
    ]);

    expect(written).toBe(2);
    expect(await preReceiveEntries(repoPath)).toEqual(["pre-receive"]);
    const hookPath = join(repoPath, "hooks", "pre-receive");
    expect(await readFile(hookPath, "utf8")).toBe(PRE_RECEIVE_HOOK_CONTENT);
    expect((await stat(hookPath)).mode & 0o777).toBe(0o755);
  });

  it("removes its temp file when the hook install fails", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    vi.mocked(rename).mockRejectedValueOnce(new Error("rename failed"));

    await expect(bootstrapSkillsRepo({ path: repoPath })).rejects.toThrow("rename failed");
    expect(await preReceiveEntries(repoPath)).toEqual(["pre-receive"]);
  });

  it("accepts a tag push (refs/tags/* not subject to main-protection)", async () => {
    const repoPath = join(workDir, "skills");
    const cloneDir = join(workDir, "clone");
    await bootstrapSkillsRepo({ path: repoPath });
    await setupClone(repoPath, cloneDir);
    await git(cloneDir, "tag", "v1.0.0");
    await git(cloneDir, "push", "origin", "v1.0.0");
    const refs = await git(repoPath, "for-each-ref", "--format=%(refname)");
    expect(refs).toContain("refs/tags/v1.0.0");
  });

  it("accepts a feature-branch deletion (zero newrev — not a force push)", async () => {
    const repoPath = join(workDir, "skills");
    const cloneDir = join(workDir, "clone");
    await bootstrapSkillsRepo({ path: repoPath });
    await setupClone(repoPath, cloneDir);
    await git(cloneDir, "push", "origin", "main:refs/heads/feature/x");
    // Now delete the remote branch.
    await git(cloneDir, "push", "origin", "--delete", "feature/x");
    const refs = await git(repoPath, "for-each-ref", "--format=%(refname)");
    expect(refs).not.toContain("refs/heads/feature/x");
  });

  it("git update-ref directly on the bare repo bypasses the hook (design escape hatch)", async () => {
    const repoPath = join(workDir, "skills");
    const cloneDir = join(workDir, "clone");
    await bootstrapSkillsRepo({ path: repoPath });
    await setupClone(repoPath, cloneDir);
    await git(cloneDir, "push", "origin", "main:refs/heads/feature/x");
    const sha = (await git(repoPath, "rev-parse", "refs/heads/feature/x")).trim();
    // Cogmo's `register` RPC will use exactly this command path to advance
    // `main` after classification. Hooks only fire on `push`, not on
    // `update-ref` against the filesystem.
    await git(repoPath, "update-ref", "refs/heads/main", sha);
    const main = (await git(repoPath, "rev-parse", "refs/heads/main")).trim();
    expect(main).toBe(sha);
  });

  it("converges to refs/heads/main even on a repo that already had main", async () => {
    // Defensive — verify the symbolic-ref call is harmless when HEAD is
    // already correct (no transient bad-state on the second boot).
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    expect((await git(repoPath, "symbolic-ref", "HEAD")).trim()).toBe("refs/heads/main");
    await bootstrapSkillsRepo({ path: repoPath });
    expect((await git(repoPath, "symbolic-ref", "HEAD")).trim()).toBe("refs/heads/main");
  });

  it("rejects a force-push (non-fast-forward) on a feature branch", async () => {
    const repoPath = join(workDir, "skills");
    const cloneDir = join(workDir, "clone");
    await bootstrapSkillsRepo({ path: repoPath });
    await setupClone(repoPath, cloneDir);

    // Initial push of feature branch.
    await git(cloneDir, "push", "origin", "main:refs/heads/feature/x");

    // Build a divergent branch with a different commit and try to force-push.
    await execFileP("bash", [
      "-c",
      `cd "${cloneDir}" && \
         git checkout -b feature-divergent main && \
         git reset --hard HEAD~0 && \
         echo divergent > other.txt && \
         git add other.txt && \
         GIT_AUTHOR_NAME=Test GIT_AUTHOR_EMAIL=test@example.com \
         GIT_COMMITTER_NAME=Test GIT_COMMITTER_EMAIL=test@example.com \
         git commit --amend -m amended`,
    ]);

    const { stderr } = await gitFails(
      cloneDir,
      "push",
      "--force",
      "origin",
      "feature-divergent:refs/heads/feature/x",
    );
    expect(stderr).toMatch(/non-fast-forward/i);
  });
});

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

/** The skills repo's verify settings, which Cogmo writes at each boot. */
const VERIFY_SETTINGS: RepoVerifySettings = {
  verifyCommand: SKILLS_VERIFY_COMMAND,
  verifyInstallCommand: SKILLS_INSTALL_COMMAND,
  authorRunsCode: false,
};
/** The row of a release that wrote `verify_command` alone. */
const EARLIER_SETTINGS: RepoVerifySettings = {
  verifyCommand: "uv run --locked --group dev .cogmo/verify",
  verifyInstallCommand: null,
  authorRunsCode: false,
};

function storedSkillsRow(
  repoPath: string,
  remoteUrl: string,
  settings: RepoVerifySettings,
): CodingRepoRow {
  return {
    id: "00000000-0000-0000-0000-000000000001",
    name: "skills",
    localPath: repoPath,
    defaultBranch: "main",
    remoteUrl,
    devcontainer: null,
    allowedBackends: ["claude"],
    ...settings,
    verifyTimeoutSeconds: 600,
    taskTokenBudget: 200_000,
    taskWallTimeSeconds: 1800,
    maxConcurrentTasks: 1,
    identityName: "default",
    createdAt: new Date(),
  };
}

async function skillsRepoWithOrigin(origin: string): Promise<string> {
  const repoPath = join(workDir, "skills");
  await bootstrapSkillsRepo({ path: repoPath });
  await execFileP("git", ["-C", repoPath, "remote", "add", "origin", origin]);
  return repoPath;
}

describe("ensureSkillsCodingRepo", () => {
  it("skips insert when bare repo has no origin and reports skipped_no_origin", async () => {
    // Without origin attached, a task on the bare repo has nowhere to push
    // its branch or open its PR. We refuse to write a `remote_url=''` row —
    // the wizard / `cogmo migrate-skills-remote` CLI is the path to attach
    // a remote.
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const codingStore = mock<CodingStore>();

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result.kind).toBe("skipped_no_origin");
    if (result.kind === "skipped_no_origin") {
      expect(result.localPath).toBe(repoPath);
    }
    expect(codingStore.insertOrRecoverRepo).not.toHaveBeenCalled();
    expect(codingStore.updateRepoRemoteUrl).not.toHaveBeenCalled();
    expect(codingStore.updateRepoVerifySettings).not.toHaveBeenCalled();
  });

  it("writes Cogmo's verify_command to an existing row even when origin is gone", async () => {
    const repoPath = join(workDir, "skills");
    await bootstrapSkillsRepo({ path: repoPath });
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockResolvedValue(
      storedSkillsRow(repoPath, "git@github.com:user/skills.git", EARLIER_SETTINGS),
    );

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result.kind).toBe("skipped_no_origin");
    expect(codingStore.updateRepoVerifySettings).toHaveBeenCalledWith(
      expect.anything(),
      "00000000-0000-0000-0000-000000000001",
      VERIFY_SETTINGS,
    );
    expect(codingStore.updateRepoRemoteUrl).not.toHaveBeenCalled();
  });

  it("inserts a `skills` row with the bare repo's origin URL on first run", async () => {
    const repoPath = await skillsRepoWithOrigin("git@github.com:operator/cogmo-skills.git");
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockResolvedValue(undefined);
    codingStore.insertOrRecoverRepo.mockImplementation(async (_tx, params) => ({
      kind: "new",
      row: storedSkillsRow(params.localPath, params.remoteUrl, params),
    }));

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result.kind).toBe("created");
    if (result.kind === "created") {
      expect(result.name).toBe(SKILLS_CODING_REPO_NAME);
      expect(result.localPath).toBe(repoPath);
      expect(result.remoteUrl).toBe("git@github.com:operator/cogmo-skills.git");
    }
    expect(codingStore.insertOrRecoverRepo).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        name: "skills",
        localPath: repoPath,
        defaultBranch: "main",
        remoteUrl: "git@github.com:operator/cogmo-skills.git",
        allowedBackends: ["claude"],
        ...VERIFY_SETTINGS,
        maxConcurrentTasks: 1,
      }),
    );
    expect(codingStore.updateRepoRemoteUrl).not.toHaveBeenCalled();
    expect(codingStore.updateRepoVerifySettings).not.toHaveBeenCalled();
  });

  it("returns unchanged without writing when the row matches bare repo origin", async () => {
    const repoPath = await skillsRepoWithOrigin("git@github.com:user/skills.git");
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockResolvedValue(
      storedSkillsRow(repoPath, "git@github.com:user/skills.git", VERIFY_SETTINGS),
    );

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result.kind).toBe("unchanged");
    if (result.kind === "unchanged") {
      expect(result.remoteUrl).toBe("git@github.com:user/skills.git");
    }
    expect(codingStore.insertOrRecoverRepo).not.toHaveBeenCalled();
    expect(codingStore.updateRepoRemoteUrl).not.toHaveBeenCalled();
    expect(codingStore.updateRepoVerifySettings).not.toHaveBeenCalled();
  });

  it("writes Cogmo's verify settings over an existing row's", async () => {
    const repoPath = await skillsRepoWithOrigin("git@github.com:user/skills.git");
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockResolvedValue(
      storedSkillsRow(repoPath, "git@github.com:user/skills.git", EARLIER_SETTINGS),
    );

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result.kind).toBe("unchanged");
    expect(codingStore.updateRepoVerifySettings).toHaveBeenCalledWith(
      expect.anything(),
      "00000000-0000-0000-0000-000000000001",
      VERIFY_SETTINGS,
    );
    expect(codingStore.updateRepoRemoteUrl).not.toHaveBeenCalled();
  });

  it("updates stale remote_url when bare repo origin changes", async () => {
    const repoPath = await skillsRepoWithOrigin("git@github.com:user/new-skills.git");
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockResolvedValue(
      storedSkillsRow(repoPath, "git@github.com:user/old-skills.git", EARLIER_SETTINGS),
    );

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result.kind).toBe("updated");
    if (result.kind === "updated") {
      expect(result.remoteUrl).toBe("git@github.com:user/new-skills.git");
      expect(result.previousRemoteUrl).toBe("git@github.com:user/old-skills.git");
    }
    expect(codingStore.updateRepoRemoteUrl).toHaveBeenCalledWith(
      expect.anything(),
      "00000000-0000-0000-0000-000000000001",
      "git@github.com:user/new-skills.git",
    );
    expect(codingStore.insertOrRecoverRepo).not.toHaveBeenCalled();
  });

  it("syncs a row a concurrent bootstrap inserted after the read missed", async () => {
    const repoPath = await skillsRepoWithOrigin("git@github.com:user/new-skills.git");
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockResolvedValue(undefined);
    codingStore.insertOrRecoverRepo.mockResolvedValue({
      kind: "recovered",
      row: storedSkillsRow(repoPath, "git@github.com:user/old-skills.git", EARLIER_SETTINGS),
    });

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result).toMatchObject({
      kind: "updated",
      remoteUrl: "git@github.com:user/new-skills.git",
      previousRemoteUrl: "git@github.com:user/old-skills.git",
    });
    expect(codingStore.updateRepoRemoteUrl).toHaveBeenCalledWith(
      expect.anything(),
      "00000000-0000-0000-0000-000000000001",
      "git@github.com:user/new-skills.git",
    );
    expect(codingStore.updateRepoVerifySettings).toHaveBeenCalledWith(
      expect.anything(),
      "00000000-0000-0000-0000-000000000001",
      VERIFY_SETTINGS,
    );
  });

  it("keeps an origin the wizard committed just before this call's snapshot", async () => {
    const oldUrl = "git@github.com:user/old-skills.git";
    const newUrl = "git@github.com:user/new-skills.git";
    const repoPath = await skillsRepoWithOrigin(oldUrl);
    // One `skills` row that reads and writes go through, standing in for the table.
    let row = storedSkillsRow(repoPath, oldUrl, EARLIER_SETTINGS);
    const codingStore = mock<CodingStore>();
    codingStore.getRepoByName.mockImplementation(async () => row);
    codingStore.updateRepoRemoteUrl.mockImplementation(async (_tx, _id, remoteUrl) => {
      row = { ...row, remoteUrl };
    });
    // The boot's first read is where its snapshot is taken. The wizard runs to
    // completion just ahead of it: re-point origin, then sync the row, as
    // `configureSkillsRemote` does.
    codingStore.getRepoByName.mockImplementationOnce(async () => {
      await execFileP("git", ["-C", repoPath, "remote", "set-url", "origin", newUrl]);
      await ensureSkillsCodingRepo(
        { runInTx: fakeRunInTx, codingStore },
        { skillsRepoPath: repoPath },
      );
      return row;
    });

    const result = await ensureSkillsCodingRepo(
      { runInTx: fakeRunInTx, codingStore },
      { skillsRepoPath: repoPath },
    );

    expect(result).toMatchObject({ kind: "unchanged", remoteUrl: newUrl });
    expect(row.remoteUrl).toBe(newUrl);
  });

  it("propagates unexpected git failures (not just missing origin)", async () => {
    const codingStore = mock<CodingStore>();

    // Point at a non-existent repo so `git -C` exits with a non-"no such remote"
    // error — proves we don't blanket-swallow git errors.
    await expect(
      ensureSkillsCodingRepo(
        { runInTx: fakeRunInTx, codingStore },
        { skillsRepoPath: join(workDir, "does-not-exist") },
      ),
    ).rejects.toThrow();
    expect(codingStore.insertOrRecoverRepo).not.toHaveBeenCalled();
    expect(codingStore.updateRepoRemoteUrl).not.toHaveBeenCalled();
  });
});
