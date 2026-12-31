import { execFile } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { ok } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ExecOptions, SandboxSession } from "../../sandbox/index.js";
import { hostSession } from "../../test/host-session.js";
import { commitWorktree, stagingCommit } from "./commit-push.js";
import { BUILD_OUTPUT_DIRS, proveLeftover } from "./prove-leftover.js";
import type { LeftoverKeptReason } from "./types.js";

const execFileP = promisify(execFile);
const taskId = "019d0000-0000-7000-8000-000000000001";
const branch = `cogmo/${taskId}`;
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

let dir: string;
let remote: string;
let clone: string;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileP("git", ["-C", cwd, ...args], { env: GIT_ENV });
  return stdout.trim();
}

function write(path: string, text: string, root = clone): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

async function commit(message: string): Promise<string> {
  await git(clone, "add", "-A");
  await git(clone, "commit", "--quiet", "-m", message);
  return git(clone, "rev-parse", "HEAD");
}

/** What `stageWorktree` commits of what the session left. */
async function commitStaged(): Promise<void> {
  const committed = await commitWorktree(async (args) => {
    const { stdout } = await execFileP("git", ["-C", clone, ...args]);
    return ok({ exitCode: 0, stdout, stderr: "" });
  }, stagingCommit(taskId));
  expect(committed.isOk()).toBe(true);
}

/** As `publishStaged`: another commit over the same tree, pushed to `ref`. */
async function publishTree(ref: string): Promise<void> {
  const sha = await git(clone, "commit-tree", "HEAD^{tree}", "-p", "origin/main", "-m", "the goal");
  await git(clone, "push", "--quiet", remote, `${sha}:${ref}`);
}

function prove(
  opts: {
    prNumber?: number;
    remoteUrl?: string;
    askpassEnv?: Record<string, string>;
    container?: Pick<SandboxSession, "execStreaming">;
  } = {},
) {
  return proveLeftover({
    container: opts.container ?? hostSession({}),
    worktreeDir: clone,
    scratchDir: join(dir, "scratch"),
    remoteUrl: opts.remoteUrl ?? remote,
    taskId,
    branch,
    prNumber: opts.prNumber ?? null,
    askpassEnv: opts.askpassEnv ?? {},
    signal: new AbortController().signal,
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "cogmo-prove-"));
  remote = join(dir, "remote.git");
  clone = join(dir, "clone");
  const seed = join(dir, "seed");
  await execFileP("git", ["init", "--quiet", "--bare", "--initial-branch=main", remote]);
  await execFileP("git", ["init", "--quiet", "--initial-branch=main", seed]);
  write("README.md", "hello\n", seed);
  write(".gitignore", `${[...BUILD_OUTPUT_DIRS].map((d) => `${d}/\n`).join("")}.env\n`, seed);
  await git(seed, "add", "-A");
  await git(seed, "commit", "--quiet", "-m", "init");
  await git(seed, "push", "--quiet", remote, "main");
  await execFileP("git", ["clone", "--quiet", remote, clone], { env: GIT_ENV });
  await git(clone, "checkout", "--quiet", "-B", branch);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("a clone that may go", () => {
  it("is one nothing was written in", async () => {
    expect(await prove()).toEqual({ kind: "proven" });
  });

  it("has its last commit on another branch, which was pushed", async () => {
    await git(clone, "checkout", "--quiet", "-b", "idea");
    write("idea.md", "x\n");
    await commit("idea");
    await git(clone, "push", "--quiet", remote, "HEAD:refs/heads/idea");
    await git(clone, "checkout", "--quiet", branch);

    expect(await prove()).toEqual({ kind: "proven" });
  });

  it("last fetched a branch the remote has since deleted", async () => {
    const other = await git(clone, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "other");
    await git(clone, "push", "--quiet", remote, `${other}:refs/heads/other`);
    await git(clone, "fetch", "--quiet", "origin");
    await git(remote, "update-ref", "-d", "refs/heads/other");

    expect(await prove()).toEqual({ kind: "proven" });
  });

  it("was cut by a git whose template has a branches directory", async () => {
    mkdirSync(join(clone, ".git/branches"), { recursive: true });

    expect(await prove()).toEqual({ kind: "proven" });
  });

  it("holds Cogmo's staging commit over the tree the task's branch has", async () => {
    write("src/a.ts", "export {};\n");
    await commitStaged();
    await publishTree(`refs/heads/${branch}`);

    expect(await prove()).toEqual({ kind: "proven" });
  });

  it("was published on a branch since deleted, and its pull request still has the tree", async () => {
    write("src/a.ts", "export {};\n");
    await commitStaged();
    await publishTree("refs/pull/7/head");

    expect(await prove({ prNumber: 7 })).toEqual({ kind: "proven" });
    expect(await prove()).toEqual({ kind: "kept", reason: "commits" });
  });

  it("has its commits on the task's WIP ref", async () => {
    write("half.ts", "wip\n");
    await commit("wip");
    await git(clone, "push", "--quiet", remote, `HEAD:refs/cogmo-wip/${taskId}`);

    expect(await prove()).toEqual({ kind: "proven" });
  });

  it.each([...BUILD_OUTPUT_DIRS])("holds ignored files under %s", async (name) => {
    write(`pkg/${name}/out.js`, "built\n");

    expect(await prove()).toEqual({ kind: "proven" });
  });
});

describe("a clone that stays", () => {
  const cases: ReadonlyArray<[string, LeftoverKeptReason, () => Promise<unknown>]> = [
    ["an untracked file", "files", async () => write("notes.md", "found it\n")],
    ["a changed file", "files", async () => write("README.md", "changed\n")],
    ["an ignored file", "ignored_files", async () => write(".env", "KEY=1\n")],
    [
      "an ignored file that has a build directory's name",
      "ignored_files",
      async () => {
        write(".git/info/exclude", "");
        appendFileSync(join(clone, ".gitignore"), "/dist\n");
        await commit("ignore a file named dist");
        await git(clone, "push", "--quiet", remote, `HEAD:refs/heads/${branch}`);
        write("dist", "a file\n");
      },
    ],
    [
      "a change git was told not to look at",
      "files",
      async () => {
        await git(clone, "update-index", "--assume-unchanged", "README.md");
        write("README.md", "changed\n");
      },
    ],
    [
      "a change of the same size and time as the file it replaced",
      "files",
      async () => {
        const at = new Date(1_700_000_000_000);
        utimesSync(join(clone, "README.md"), at, at);
        await git(clone, "status");
        write("README.md", "HELLO\n");
        utimesSync(join(clone, "README.md"), at, at);
      },
    ],
    [
      "files the clone's config points git away from",
      "files",
      async () => {
        write("notes.md", "found it\n");
        await git(clone, "config", "core.worktree", join(dir, "seed"));
      },
    ],
    [
      "text an attribute hides",
      "files",
      async () => {
        write(".gitattributes", "note ident\n");
        write("note", "$Id$\n");
        await commit("a note");
        await git(clone, "push", "--quiet", remote, `HEAD:refs/heads/${branch}`);
        write("note", "$Id: the only copy $\n");
      },
    ],
    [
      "a staged version edited again since",
      "staged",
      async () => {
        write("README.md", "staged\n");
        await git(clone, "add", "README.md");
        write("README.md", "hello\n");
      },
    ],
    [
      "a stash",
      "stash",
      async () => {
        write("README.md", "stashed\n");
        await git(clone, "stash");
      },
    ],
    [
      "a commit on another branch",
      "commits",
      async () => {
        await git(clone, "checkout", "--quiet", "-b", "idea");
        write("idea.md", "x\n");
        await commit("idea");
        await git(clone, "checkout", "--quiet", branch);
      },
    ],
    [
      "a commit only a branch names",
      "commits",
      async () => {
        const idea = await git(clone, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "idea");
        await git(clone, "branch", "idea", idea);
        rmSync(join(clone, ".git/logs/refs/heads/idea"));
      },
    ],
    [
      "a commit only ORIG_HEAD names",
      "commits",
      async () => {
        const idea = await git(clone, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "idea");
        write(".git/ORIG_HEAD", `${idea}\n`);
      },
    ],
    [
      "a commit fetched from elsewhere",
      "commits",
      async () => {
        const idea = await git(clone, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "idea");
        write(".git/FETCH_HEAD", `${idea}\t\tbranch 'idea' of ../fork\n`);
      },
    ],
    [
      "the message of a commit that failed",
      "git_state",
      async () => write(".git/COMMIT_EDITMSG", "why the other approach failed\n"),
    ],
    [
      "a file in git's old branches directory",
      "git_state",
      async () => write(".git/branches/notes", "x\n"),
    ],
    [
      "a branch its config hides from a fetch",
      "commits",
      async () => {
        await git(clone, "checkout", "--quiet", "-b", "hidden");
        write("idea.md", "x\n");
        await commit("idea");
        await git(clone, "checkout", "--quiet", branch);
        await git(clone, "config", "uploadpack.hideRefs", "refs/heads/hidden");
      },
    ],
    [
      "a commit only the reflog names",
      "commits",
      async () => {
        write("idea.md", "x\n");
        await commit("idea");
        await git(clone, "reset", "--quiet", "--hard", "HEAD~1");
      },
    ],
    [
      "a commit of the session's own over a published tree",
      "commits",
      async () => {
        write("a.ts", "x\n");
        await commit("why the other approach failed");
        await publishTree(`refs/heads/${branch}`);
      },
    ],
    [
      "Cogmo's staging commit over a tree that was never published",
      "commits",
      async () => {
        write("a.ts", "x\n");
        await commitStaged();
      },
    ],
    [
      "a commit pushed to a branch that was deleted",
      "commits",
      async () => {
        write("a.ts", "x\n");
        await commit("a");
        await git(clone, "push", "--quiet", "origin", "HEAD:refs/heads/gone");
        await git(remote, "update-ref", "-d", "refs/heads/gone");
      },
    ],
    [
      "a commit on a detached HEAD",
      "commits",
      async () => {
        await git(clone, "checkout", "--quiet", "--detach");
        write("a.ts", "x\n");
        await commit("a");
      },
    ],
    [
      "a message on a tag of a published commit",
      "tag",
      async () => git(clone, "tag", "-a", "v2", "-m", "release notes"),
    ],
    [
      "a tag the remote has elsewhere",
      "tag",
      async () => {
        await git(clone, "tag", "v1", "HEAD");
        const other = await git(clone, "commit-tree", "HEAD^{tree}", "-m", "other");
        await git(clone, "push", "--quiet", remote, `${other}:refs/tags/v1`);
      },
    ],
    [
      "an LFS store",
      "git_state",
      async () => write(".git/lfs/objects/ab/cd/abcd", "the real content\n"),
    ],
    ["a lock", "git_state", async () => write(".git/index.lock", "")],
    ["a hook", "git_state", async () => write(".git/hooks/pre-commit", "#!/bin/sh\n")],
    [
      "a file beside git's excludes",
      "git_state",
      async () => write(".git/info/recovery.sh", "x\n"),
    ],
    [
      "a second repository in a build directory",
      "git_state",
      async () => {
        await execFileP("git", ["init", "--quiet", join(clone, "node_modules/fork")]);
      },
    ],
    [
      "files under a submodule that was never initialised",
      "git_state",
      async () => {
        const sha = await git(clone, "rev-parse", "HEAD");
        await git(clone, "update-index", "--add", "--cacheinfo", `160000,${sha},vendor/lib`);
        await git(clone, "commit", "--quiet", "-m", "submodule");
        await git(clone, "push", "--quiet", remote, `HEAD:refs/heads/${branch}`);
        write("vendor/lib/recovery.patch", "x\n");
      },
    ],
    [
      "a store it borrows objects from",
      "git_state",
      async () => write(".git/objects/info/alternates", "/nowhere\n"),
    ],
  ];

  it.each(cases)("holds %s", async (_name, reason, arrange) => {
    await arrange();

    expect(await prove()).toEqual({ kind: "kept", reason });
    expect(existsSync(clone)).toBe(true);
  });
});

it("says nothing about a clone whose remote can't be read", async () => {
  expect(await prove({ remoteUrl: join(dir, "nowhere") })).toMatchObject({ kind: "unavailable" });
});

it.each([
  ["a command is killed", "diff-index", "exit 137"],
  ["its git directories can't be made", "init --quiet --bare", "exit 1"],
])("says nothing about a clone when %s", async (_name, part, script) => {
  const host = hostSession({});
  const container = {
    execStreaming: (cmd: string[], opts?: ExecOptions) =>
      host.execStreaming(cmd.join(" ").includes(part) ? ["sh", "-c", script] : cmd, opts),
  };

  expect(await prove({ container })).toMatchObject({ kind: "unavailable" });
});

it("runs no git in the clone while it fetches", async () => {
  const trace = join(dir, "trace");

  expect(await prove({ askpassEnv: { GIT_TRACE: trace } })).toEqual({ kind: "proven" });
  const ran = readFileSync(trace, "utf8");
  expect(ran).toContain("fetch");
  expect(ran).not.toContain(`--git-dir=${clone}`);
});

it("tells the fetch alone where the credential is", async () => {
  const host = hostSession({});
  const seen: Array<{ cmd: ReadonlyArray<string>; opts: ExecOptions | undefined }> = [];
  await proveLeftover({
    container: {
      execStreaming: (cmd, opts) => {
        seen.push({ cmd, opts });
        return host.execStreaming(cmd, opts);
      },
    },
    worktreeDir: clone,
    scratchDir: join(dir, "scratch"),
    remoteUrl: remote,
    taskId,
    branch,
    prNumber: null,
    askpassEnv: { GIT_ASKPASS: "/helper" },
    signal: new AbortController().signal,
  });

  const withCredential = seen.filter(({ opts }) => opts?.env?.GIT_ASKPASS !== undefined);
  expect(withCredential).toHaveLength(1);
  expect(withCredential[0]?.cmd).toContain("fetch");
});
