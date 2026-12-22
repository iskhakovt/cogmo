import { execFile } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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

  const stage = (signal = new AbortController().signal) =>
    stageWorktree({
      container: hostSession({ "/workspace": worktree, "/cogmo-verify/tree": tree }),
      worktreeDir: "/workspace",
      treeDir: "/cogmo-verify/tree",
      taskId: "t",
      branch: "cogmo/t",
      remoteUrl: REMOTE_URL,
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
  function session(failing: string | null) {
    const commands: string[][] = [];
    const fake = fakeCodingSandbox(async (cmd) => {
      commands.push([...cmd]);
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

  it("runs nothing in a container this process did not start", async () => {
    const taskId = await verifyingTask();
    const s = session(null);
    s.fake.setResumable(false);

    const staged = await stageTree(s.deps, { taskId, token: TOKEN, state: LIVE_STATE }, BOUNDS);

    expect(staged._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason: "sandbox_not_released" });
    expect(s.commands).toEqual([]);
  });
});
