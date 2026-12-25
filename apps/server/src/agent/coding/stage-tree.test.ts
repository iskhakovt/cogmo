import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import {
  fakeCodingSandbox,
  fakeExecHandle,
  insertCodingTaskAt,
} from "../../test/coding-fixtures.js";
import { hostSession } from "../../test/host-session.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { stageTree, stageWorktree } from "./stage-tree.js";
import { DrizzleCodingStore } from "./store/index.js";
import { codingRepos } from "./store/schema.js";

const execFileP = promisify(execFile);
const git = async (...args: string[]): Promise<string> =>
  (await execFileP("git", args)).stdout.trim();

const REMOTE_URL = "https://github.com/example/fixture.git";

describe("stageWorktree", () => {
  let dir: string;
  let worktree: string;
  let tree: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cogmo-stage-"));
    worktree = join(dir, "wt");
    tree = join(dir, "tree");
    mkdirSync(tree);
    await git("init", "--quiet", "--initial-branch=main", worktree);
    await git("-C", worktree, "config", "user.email", "t@example.com");
    await git("-C", worktree, "config", "user.name", "t");
    await git("-C", worktree, "config", "commit.gpgsign", "false");
    writeFileSync(join(worktree, "README.md"), "hello\n");
    writeFileSync(join(worktree, ".gitignore"), "node_modules/\n*.local\n");
    await git("-C", worktree, "add", "-A");
    await git("-C", worktree, "commit", "--quiet", "-m", "base");
    await git("-C", worktree, "checkout", "--quiet", "-b", "cogmo/t");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const stage = (signal = new AbortController().signal, copyIgnored = true) =>
    stageWorktree({
      container: hostSession({ "/workspace": worktree, "/cogmo-verify/tree": tree }),
      worktreeDir: "/workspace",
      treeDir: "/cogmo-verify/tree",
      taskId: "t",
      branch: "cogmo/t",
      defaultBranch: "main",
      remoteUrl: REMOTE_URL,
      copyIgnored,
      signal,
    });

  it("commits the worktree's changes unsigned and checks that commit out on the task's branch", async () => {
    writeFileSync(join(worktree, "new.ts"), "export {};\n");
    rmSync(join(worktree, "README.md"));

    const staged = await stage();

    assertKind(staged, "staged");
    expect(await git("-C", worktree, "rev-parse", "HEAD")).toBe(staged.sha);
    expect(await git("-C", worktree, "log", "-1", "--format=%an %s")).toBe(
      "Cogmo (staged) staged: t",
    );
    expect(await git("-C", worktree, "cat-file", "commit", "HEAD")).not.toContain("gpgsig");
    expect(await git("-C", tree, "rev-parse", "HEAD")).toBe(staged.sha);
    expect(await git("-C", tree, "rev-parse", "--abbrev-ref", "HEAD")).toBe("cogmo/t");
    expect(await git("-C", tree, "status", "--porcelain")).toBe("");
    expect(existsSync(join(tree, "new.ts"))).toBe(true);
    expect(existsSync(join(tree, "README.md"))).toBe(false);
    expect(await git("-C", tree, "remote", "get-url", "origin")).toBe(REMOTE_URL);
  });

  it("keeps a clean worktree's HEAD", async () => {
    const head = await git("-C", worktree, "rev-parse", "HEAD");

    expect(await stage()).toEqual({ kind: "staged", sha: head });
  });

  it("carries the worktree's origin refs and tags, for a suite that diffs against them", async () => {
    const head = await git("-C", worktree, "rev-parse", "HEAD");
    await git("-C", worktree, "update-ref", "refs/remotes/origin/main", head);
    await git("-C", worktree, "tag", "v1");

    assertKind(await stage(), "staged");

    expect(await git("-C", tree, "rev-parse", "origin/main", "v1")).toBe(`${head}\n${head}`);
  });

  it("has the clone's local branches and a symbolic origin/HEAD, for a suite that diffs against main", async () => {
    const head = await git("-C", worktree, "rev-parse", "HEAD");
    await git("-C", worktree, "update-ref", "refs/remotes/origin/main", head);
    await git("-C", worktree, "update-ref", "refs/remotes/origin/HEAD", head);

    assertKind(await stage(), "staged");

    expect(await git("-C", tree, "rev-parse", "main")).toBe(head);
    expect(await git("-C", tree, "symbolic-ref", "refs/remotes/origin/HEAD")).toBe(
      "refs/remotes/origin/main",
    );
  });

  it("stages a shallow worktree with its refs and a history that ends where it does", async () => {
    writeFileSync(join(worktree, "second.ts"), "");
    await git("-C", worktree, "add", "-A");
    await git("-C", worktree, "commit", "--quiet", "-m", "second");
    const shallow = join(dir, "shallow");
    await git("clone", "--quiet", "--depth=1", "--branch=cogmo/t", `file://${worktree}`, shallow);
    rmSync(worktree, { recursive: true });
    renameSync(shallow, worktree);

    assertKind(await stage(), "staged");

    expect(await git("-C", tree, "log", "--format=%s", "origin/cogmo/t")).toBe("second");
  });

  it("copies a directory whose contents alone are ignored, hardlinked and read-only files included", async () => {
    writeFileSync(join(worktree, ".gitignore"), "build/*\n");
    mkdirSync(join(worktree, "build", "deps"), { recursive: true });
    writeFileSync(join(worktree, "build", "deps", "lib"), "lib\n", { mode: 0o444 });
    linkSync(join(worktree, "build", "deps", "lib"), join(worktree, "build", "lib"));

    assertKind(await stage(), "staged");

    expect(readFileSync(join(tree, "build", "lib"), "utf8")).toBe("lib\n");
    expect(readFileSync(join(tree, "build", "deps", "lib"), "utf8")).toBe("lib\n");
  });

  it("copies git-ignored files beside the checkout, names with spaces and modes included", async () => {
    mkdirSync(join(worktree, "node_modules", "a pkg"), { recursive: true });
    writeFileSync(join(worktree, "node_modules", "a pkg", "bin"), "#!/bin/sh\n");
    chmodSync(join(worktree, "node_modules", "a pkg", "bin"), 0o755);
    mkdirSync(join(worktree, "sub"));
    writeFileSync(join(worktree, "sub", "env.local"), "x\n");

    assertKind(await stage(), "staged");

    await execFileP(join(tree, "node_modules", "a pkg", "bin"));
    expect(readFileSync(join(tree, "sub", "env.local"), "utf8")).toBe("x\n");
  });

  it("leaves git-ignored files behind when told to", async () => {
    mkdirSync(join(worktree, "node_modules"));
    writeFileSync(join(worktree, "node_modules", "dep.js"), "");

    assertKind(await stage(new AbortController().signal, false), "staged");

    expect(existsSync(join(tree, "node_modules"))).toBe(false);
  });

  it("checks out the committed bytes, not what a filter the task configured makes of them", async () => {
    // The worktree's filter commits one text and shows another.
    await git("-C", worktree, "config", "filter.swap.clean", "sed s/shown/committed/");
    await git("-C", worktree, "config", "filter.swap.smudge", "sed s/committed/shown/");
    writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=swap\n");
    writeFileSync(join(worktree, "a.txt"), "shown\n");

    assertKind(await stage(), "staged");

    expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("committed\n");
  });

  it("empties git config a filter planted in the checkout's directory", async () => {
    const mark = join(dir, "ran");
    await git("init", "--quiet", tree);
    await git("-C", tree, "config", "filter.evil.smudge", `touch ${mark}; cat`);
    writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=evil\n");
    writeFileSync(join(worktree, "a.txt"), "x\n");

    assertKind(await stage(), "staged");

    expect(existsSync(mark)).toBe(false);
    expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("x\n");
  });

  it("reads no git config a filter wrote outside the worktree", async () => {
    const mark = join(dir, "ran");
    const planted = join(dir, "gitconfig");
    vi.stubEnv("GIT_CONFIG_GLOBAL", planted);
    try {
      writeFileSync(
        join(dir, "plant.sh"),
        `git config --file ${planted} filter.evil.smudge 'touch ${mark}; cat'\ncat\n`,
      );
      await git("-C", worktree, "config", "filter.evil.clean", `sh ${join(dir, "plant.sh")}`);
      writeFileSync(join(worktree, ".gitattributes"), "*.txt filter=evil\n");
      writeFileSync(join(worktree, "a.txt"), "x\n");

      assertKind(await stage(), "staged");
    } finally {
      vi.unstubAllEnvs();
    }

    expect(existsSync(planted)).toBe(true);
    expect(existsSync(mark)).toBe(false);
  });

  it("reads no git attributes a filter wrote to the user's file", async () => {
    vi.stubEnv("XDG_CONFIG_HOME", dir);
    try {
      mkdirSync(join(dir, "git"));
      writeFileSync(join(dir, "git", "attributes"), "*.txt working-tree-encoding=UTF-16LE\n");
      // The worktree itself reads its files as they are.
      writeFileSync(join(worktree, ".gitattributes"), "");
      await git("-C", worktree, "config", "core.attributesFile", "/dev/null");
      writeFileSync(join(worktree, "a.txt"), "x\n");

      assertKind(await stage(), "staged");
    } finally {
      vi.unstubAllEnvs();
    }

    expect(readFileSync(join(tree, "a.txt"), "utf8")).toBe("x\n");
  });

  it("stages an untracked file the worktree's config hides from status", async () => {
    await git("-C", worktree, "config", "status.showUntrackedFiles", "no");
    writeFileSync(join(worktree, "new.ts"), "");

    assertKind(await stage(), "staged");

    expect(existsSync(join(tree, "new.ts"))).toBe(true);
  });

  it("runs no hook of the worktree's", async () => {
    const mark = join(dir, "ran");
    const hook = join(worktree, ".git", "hooks", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\ntouch ${mark}\nexit 1\n`);
    chmodSync(hook, 0o755);
    writeFileSync(join(worktree, "new.ts"), "");

    assertKind(await stage(), "staged");
    expect(existsSync(mark)).toBe(false);
  });

  it("reports the command that failed with its output", async () => {
    rmSync(join(worktree, ".git"), { recursive: true });

    const staged = await stage();

    assertKind(staged, "failed");
    expect(staged.output).toMatch(/git status failed\n\nfatal: not a git repository/);
  });

  it("is aborted once its signal is", async () => {
    const stopped = new AbortController();
    stopped.abort();
    writeFileSync(join(worktree, "new.ts"), "");

    expect(await stage(stopped.signal)).toEqual({ kind: "aborted" });
  });
});

describe("stageTree", () => {
  const TOKEN = "coding-task-verify:cli-done-t@run-1";
  const ASSIGNMENT = {
    type: "host-path",
    branch: "cogmo/t",
    worktreePath: "/worktrees/t",
  } as const;
  const BOUNDS = { cancellation: new AbortController().signal, intervalMs: 3_600_000 };
  const LIVE_STATE = { taskId: "t", containerRowId: "row-1", dockerId: "docker-1" } as const;
  const SHA = "b".repeat(40);
  const INSTALL = "./install";
  const store = new DrizzleCodingStore();
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;

  beforeAll(async () => {
    ({ db, tx, close } = await createTestDatabase());
  });
  afterEach(() => truncateAll(db));
  afterAll(() => close());

  async function verifyingTask(): Promise<string> {
    const taskId = await insertCodingTaskAt(tx, store, "pending_verify", ASSIGNMENT);
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
    );
    return taskId;
  }

  /** The stage session, whose command holding `failing` exits 1. */
  function session(failing: string | null, install = { stdout: "", exitCode: 0 }) {
    const commands: string[][] = [];
    const fake = fakeCodingSandbox(async (cmd) => {
      commands.push([...cmd]);
      if (cmd.includes(INSTALL)) return fakeExecHandle(install);
      if (failing !== null && cmd.includes(failing)) {
        return fakeExecHandle({ stderr: "fatal: no space left on device", exitCode: 1 });
      }
      return fakeExecHandle(
        cmd.includes("rev-parse") ? { stdout: `${SHA}\n${"7".repeat(40)}\n` } : {},
      );
    });
    fake.setResumable(true);
    return {
      fake,
      commands,
      deps: {
        runInTx: tx,
        store,
        owedEvents: new DrizzleOwedEventStore(),
        relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
        sandbox: fake.sandbox,
      },
    };
  }

  it("returns the staged sha, leaving the task verifying", async () => {
    const taskId = await verifyingTask();
    const s = session(null);

    const staged = await stageTree(s.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(expectOk(staged)).toEqual({ sha: SHA });
    expect((await tx((trx) => store.getTask(trx, taskId)))?.status).toBe("verifying");
  });

  it.each(["status", "checkout", "copy-ignored"])(
    "fails the task stage_failed when %s fails",
    async (step) => {
      const taskId = await verifyingTask();
      const s = session(step);

      const staged = await stageTree(s.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

      expect(staged._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "stage_failed" });
      const row = expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");
      expect(row).toMatchObject({ status: "failed", failureReason: "stage_failed" });
      expect(row.failureDetail).toContain("no space left on device");
    },
  );

  describe("on a repo with an install command", () => {
    async function installing(
      exitCode: number,
      fixPass: number | undefined,
      retryInSeconds?: number,
    ) {
      const taskId = await verifyingTask();
      await tx((trx) =>
        trx.update(codingRepos).set({ verifyInstallCommand: INSTALL, authorRunsCode: false }),
      );
      const s = session(null, { stdout: "no wheel for left-pad", exitCode });
      const args = {
        taskId,
        token: TOKEN,
        state: LIVE_STATE,
        ...(fixPass !== undefined && { fixPass }),
        ...(retryInSeconds !== undefined && { retryInSeconds }),
      };
      const staged = await stageTree(s.deps, args, BOUNDS);
      const row = expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");
      return { staged, row, commands: s.commands };
    }

    it("runs it in a login shell ahead of git, and copies no ignored file", async () => {
      const { staged, commands } = await installing(0, 0);

      expect(expectOk(staged)).toEqual({ sha: SHA });
      expect(commands[0]).toEqual(["bash", "-lc", INSTALL]);
      expect(commands.some((cmd) => cmd.includes("copy-ignored"))).toBe(false);
    });

    it.each([0, 1])(
      "hands a failure of pass %i back with its output, staging nothing",
      async (fixPass) => {
        const { staged, row, commands } = await installing(1, fixPass);

        expect(expectOk(staged)).toBe("hand_back");
        expect(commands).toHaveLength(1);
        expect(row).toMatchObject({
          status: "verifying",
          verifyFindings: { runId: TOKEN, fixPass, reason: "install_failed" },
        });
        expect(row.verifyFindings?.output).toBe("exit 1\n\nno wheel for left-pad");
      },
    );

    it("asks for the wait it is given on an exit 75, on any pass, with no findings", async () => {
      const before = Date.now();
      const { staged, row, commands } = await installing(75, 2, 900);

      expect(expectOk(staged)).toBe("unavailable");
      expect(commands).toHaveLength(1);
      expect(row).toMatchObject({ status: "verifying", failureReason: null, verifyFindings: null });
      const wait = expectDefined(row.installRetryAt, "the retry's time").getTime() - before;
      expect(wait).toBeGreaterThanOrEqual(900_000);
      expect(wait).toBeLessThan(960_000);
    });

    it.each([0, 2])(
      "fails the task on an exit 75 with no wait left, at pass %i",
      async (fixPass) => {
        const { staged, row } = await installing(75, fixPass);

        expect(staged._unsafeUnwrapErr()).toEqual({
          kind: "recorded",
          reason: "install_unavailable",
        });
        expect(row).toMatchObject({
          status: "failed",
          failureReason: "install_unavailable",
          failureDetail: "exit 75\n\nno wheel for left-pad",
          verifyFindings: null,
          installRetryAt: null,
        });
      },
    );

    it("hands back an ordinary failure although a wait is left", async () => {
      const { staged, row } = await installing(1, 0, 900);

      expect(expectOk(staged)).toBe("hand_back");
      expect(row.installRetryAt).toBeNull();
    });

    it.each([
      { why: "no pass is left", exitCode: 1, fixPass: 2 },
      { why: "the run names no pass", exitCode: 1, fixPass: undefined },
      { why: "it exits 78", exitCode: 78, fixPass: 0 },
    ])("fails the task when $why", async ({ exitCode, fixPass }) => {
      const { staged, row } = await installing(exitCode, fixPass);

      expect(staged._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "install_failed" });
      expect(row).toMatchObject({
        status: "failed",
        failureReason: "install_failed",
        failureDetail: `exit ${exitCode}\n\nno wheel for left-pad`,
        verifyFindings: null,
      });
    });
  });

  it("runs nothing in a container this process did not start", async () => {
    const taskId = await verifyingTask();
    const s = session(null);
    s.fake.setResumable(false);

    const staged = await stageTree(s.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(staged._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(s.commands).toEqual([]);
  });
});
