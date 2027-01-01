import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import type { SandboxSession } from "../../sandbox/index.js";
import { generateSshKeyPair } from "../../secrets/ssh-keygen.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import {
  codingTaskRow,
  fakeCodingSandbox,
  fakeExecHandle,
  identitySecrets,
  insertCodingTaskAt,
  REFUSED_PRESUBMIT_VERDICT,
} from "../../test/coding-fixtures.js";
import { hostSession } from "../../test/host-session.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { type PublishParent, publishParent, publishStaged, publishTree } from "./publish-tree.js";
import { DrizzleCodingStore } from "./store/index.js";

const execFileP = promisify(execFile);
const git = async (...args: string[]): Promise<string> =>
  (await execFileP("git", args)).stdout.trim();

const BASE_SHA = "a".repeat(40);
const ASSIGNMENT = { type: "host-path", branch: "cogmo/t", worktreePath: "/worktrees/t" } as const;

describe("publishParent", () => {
  const PUBLISHED = { commitSha: "d".repeat(40), treeSha: "e".repeat(40) };
  const based = { ...ASSIGNMENT, baseSha: BASE_SHA };

  it.each([
    {
      name: "the published commit, over a refused verdict and the base",
      row: {
        publishedCommit: PUBLISHED,
        presubmitVerdict: REFUSED_PRESUBMIT_VERDICT,
        worktreeAssignment: based,
      },
      parent: { kind: "published", sha: PUBLISHED.commitSha },
    },
    {
      name: "a refused verdict's sha, for a task pushed without a published commit",
      row: { presubmitVerdict: REFUSED_PRESUBMIT_VERDICT, worktreeAssignment: based },
      parent: { kind: "published", sha: REFUSED_PRESUBMIT_VERDICT.sha },
    },
    {
      name: "the base, before the first push",
      row: { worktreeAssignment: based },
      parent: { kind: "base", sha: BASE_SHA },
    },
    {
      name: "nothing recorded, for an assignment with no base",
      row: { worktreeAssignment: ASSIGNMENT },
      parent: { kind: "unrecorded" },
    },
  ])("is $name", ({ row, parent }) => {
    expect(publishParent(codingTaskRow(row))).toEqual(parent);
  });
});

describe("publishStaged", () => {
  const branch = "cogmo/t";
  let dir: string;
  let worktree: string;
  let bare: string;
  let base: string;
  let signingKeyPath: string;
  let publishes: number;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "cogmo-publish-"));
    worktree = join(dir, "wt");
    bare = join(dir, "remote.git");
    signingKeyPath = join(dir, "signing-key");
    writeFileSync(signingKeyPath, generateSshKeyPair("ecdsa-p384", "test@example.com").privateKey, {
      mode: 0o600,
    });
    publishes = 0;
    await git("init", "--quiet", "--bare", "--initial-branch=main", bare);
    await git("init", "--quiet", "--initial-branch=main", worktree);
    await git("-C", worktree, "config", "user.email", "t@example.com");
    await git("-C", worktree, "config", "user.name", "t");
    await git("-C", worktree, "config", "commit.gpgsign", "false");
    base = await commitFile("README.md", "hello\n");
    await git("-C", worktree, "push", "--quiet", bare, "main");
    await git("-C", worktree, "checkout", "--quiet", "-b", branch);
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function commitFile(name: string, text: string): Promise<string> {
    writeFileSync(join(worktree, name), text);
    await git("-C", worktree, "add", "-A");
    await git("-C", worktree, "commit", "--quiet", "-m", `write ${name}`);
    return git("-C", worktree, "rev-parse", "HEAD");
  }

  /** Each publish in a scratch repository of its own, as each has a container of its own. */
  const publish = (
    stagedSha: string,
    parent: PublishParent,
    opts: {
      container?: Pick<SandboxSession, "execStreaming">;
      signal?: AbortSignal;
      remoteUrl?: string;
    } = {},
  ) =>
    publishStaged({
      container: opts.container ?? hostSession({ "/workspace": worktree }),
      worktreeDir: "/workspace",
      scratchGitDir: join(dir, `scratch-${++publishes}.git`),
      remoteUrl: opts.remoteUrl ?? bare,
      branch,
      stagedSha,
      parent,
      message: "do a thing",
      author: { name: "cogmo-bot", email: "bot@example.com" },
      signingKeyPath,
      askpassEnv: { GIT_ASKPASS: "/askpass/helper", GIT_TERMINAL_PROMPT: "0" },
      signal: opts.signal ?? new AbortController().signal,
    });

  const remoteTip = () => git("-C", bare, "rev-parse", `refs/heads/${branch}`);

  it("pushes the staged tree as one signed commit on the base, by the identity", async () => {
    await commitFile("a.ts", "1\n");
    const staged = await commitFile("b.ts", "2\n");

    const published = await publish(staged, { kind: "base", sha: base });

    assertKind(published, "pushed");
    expect(published.treeSha).toBe(await git("-C", worktree, "rev-parse", "HEAD^{tree}"));
    expect(await remoteTip()).toBe(published.commitSha);
    expect(await git("-C", bare, "log", "-1", "--format=%P|%T|%an|%ae|%s", branch)).toBe(
      `${base}|${published.treeSha}|cogmo-bot|bot@example.com|do a thing`,
    );
    expect(await git("-C", bare, "cat-file", "commit", branch)).toContain(
      "-----BEGIN SSH SIGNATURE-----",
    );
  });

  // The hybrid, and the devbase image's own OpenSSH, are in
  // `verify-sessions.container.integration.test.ts`.
  it.each(["ecdsa-p384", "ecdsa-p521", "rsa-4096"] as const)(
    "signs with a %s key, which verifies against no other key",
    async (type) => {
      const [key, other] = [generateSshKeyPair(type, "a"), generateSshKeyPair(type, "b")];
      writeFileSync(signingKeyPath, key.privateKey, { mode: 0o600 });

      assertKind(
        await publish(await commitFile("a.ts", "1\n"), { kind: "base", sha: base }),
        "pushed",
      );

      const verify = async (publicKey: string) => {
        const signers = join(dir, "signers");
        writeFileSync(signers, `bot@example.com ${publicKey}\n`);
        return git(
          "-C",
          bare,
          "-c",
          `gpg.ssh.allowedSignersFile=${signers}`,
          "verify-commit",
          branch,
        );
      };
      await expect(verify(key.publicKey)).resolves.toBeDefined();
      await expect(verify(other.publicKey)).rejects.toThrow();
    },
  );

  it("descends from the published commit after the worktree's history was rewritten", async () => {
    const first = await publish(await commitFile("a.ts", "1\n"), { kind: "base", sha: base });
    assertKind(first, "pushed");
    await git("-C", worktree, "checkout", "--quiet", "--orphan", "rewritten");
    const staged = await commitFile("a.ts", "2\n");

    const second = await publish(staged, { kind: "published", sha: first.commitSha });

    assertKind(second, "pushed");
    expect(await git("-C", bare, "rev-parse", `${branch}^`)).toBe(first.commitSha);
    expect(await git("-C", bare, "show", `${branch}:a.ts`)).toBe("2");
  });

  it("publishes the parent again for an unchanged tree", async () => {
    const staged = await commitFile("a.ts", "1\n");
    const first = await publish(staged, { kind: "base", sha: base });
    assertKind(first, "pushed");

    expect(await publish(staged, { kind: "published", sha: first.commitSha })).toEqual(first);
    expect(await remoteTip()).toBe(first.commitSha);
  });

  it("refuses a worktree whose HEAD moved after staging, pushing nothing", async () => {
    const staged = await commitFile("a.ts", "1\n");
    await commitFile("b.ts", "2\n");

    const published = await publish(staged, { kind: "base", sha: base });

    assertKind(published, "failed");
    expect(published.output).toMatch(/HEAD moved/);
    await expect(remoteTip()).rejects.toThrow();
  });

  it("reports a branch moved off the parent's line as a conflict, forcing nothing", async () => {
    const other = await commitFile("theirs.ts", "x\n");
    await git("-C", worktree, "push", "--quiet", bare, `HEAD:refs/heads/${branch}`);
    await git("-C", worktree, "reset", "--quiet", "--hard", base);
    const staged = await commitFile("ours.ts", "y\n");

    assertKind(await publish(staged, { kind: "base", sha: base }), "branch_conflict");
    expect(await remoteTip()).toBe(other);
  });

  it("publishes from a shallow worktree, onto the base its history ends at", async () => {
    base = await commitFile("base.ts", "1");
    await git("-C", worktree, "push", "--quiet", bare, "HEAD:main");
    const staged = await commitFile("a.ts", "1");
    const shallow = join(dir, "shallow");
    await git("clone", "--quiet", "--depth=2", `--branch=${branch}`, `file://${worktree}`, shallow);
    rmSync(worktree, { recursive: true });
    renameSync(shallow, worktree);

    const published = await publish(staged, { kind: "base", sha: base });

    assertKind(published, "pushed");
    expect(await remoteTip()).toBe(published.commitSha);
  });

  it("publishes a root commit to a repo with no branch", async () => {
    const empty = join(dir, "empty.git");
    await git("init", "--quiet", "--bare", empty);
    const staged = await commitFile("a.ts", "1\n");

    assertKind(await publish(staged, { kind: "unrecorded" }, { remoteUrl: empty }), "pushed");
    expect(await git("-C", empty, "log", "-1", "--format=%P", branch)).toBe("");
  });

  it("refuses a task with no recorded base on a repo that has a branch", async () => {
    const published = await publish(await commitFile("a.ts", "1\n"), { kind: "unrecorded" });

    assertKind(published, "failed");
    expect(published.output).toMatch(/records no base commit/);
    await expect(remoteTip()).rejects.toThrow();
  });

  it("runs nothing the worktree's config or hooks name", async () => {
    const mark = join(dir, "ran");
    const evil = join(dir, "evil");
    writeFileSync(evil, `#!/bin/sh\ntouch ${mark}\ncat\n`);
    chmodSync(evil, 0o755);
    const staged = await commitFile("a.ts", "1\n");
    for (const [key, value] of [
      ["core.fsmonitor", evil],
      ["core.sshCommand", evil],
      ["credential.helper", `!${evil}`],
      ["uploadpack.packObjectsHook", evil],
      ["gpg.ssh.program", evil],
      ["filter.evil.smudge", evil],
      ["url.ext::sh.insteadOf", bare],
    ] as const) {
      await git("-C", worktree, "config", key, value);
    }
    for (const name of ["pre-push", "pre-commit", "reference-transaction", "post-checkout"]) {
      const hook = join(worktree, ".git", "hooks", name);
      writeFileSync(hook, `#!/bin/sh\ntouch ${mark}\n`);
      chmodSync(hook, 0o755);
    }

    assertKind(await publish(staged, { kind: "base", sha: base }), "pushed");
    expect(existsSync(mark)).toBe(false);
  });

  it("gives the askpass env only to the commands that reach the remote", async () => {
    const staged = await commitFile("a.ts", "1\n");
    const first = await publish(staged, { kind: "base", sha: base });
    assertKind(first, "pushed");
    const next = await commitFile("a.ts", "2\n");
    const host = hostSession({ "/workspace": worktree });
    const exec: MockInstance<typeof host.execStreaming> = vi.spyOn(host, "execStreaming");

    assertKind(
      await publish(next, { kind: "published", sha: first.commitSha }, { container: host }),
      "pushed",
    );

    const authenticated = exec.mock.calls.filter(([, o]) => o?.env?.GIT_ASKPASS !== undefined);
    expect(authenticated.map(([cmd]) => cmd.find((a) => a === "fetch" || a === "push"))).toEqual([
      "fetch",
      "push",
    ]);
    for (const [cmd] of authenticated) {
      expect(cmd).toContain(bare);
      expect(cmd).not.toContain("/workspace");
    }
  });

  it("is aborted once its signal is, pushing nothing", async () => {
    const staged = await commitFile("a.ts", "1\n");
    const stopped = new AbortController();
    stopped.abort();

    expect(await publish(staged, { kind: "base", sha: base }, { signal: stopped.signal })).toEqual({
      kind: "aborted",
    });
    await expect(remoteTip()).rejects.toThrow();
  });
});

describe("publishTree", () => {
  const TOKEN = "coding-task-verify:cli-done-t@run-1";
  const BOUNDS = { cancellation: new AbortController().signal, intervalMs: 3_600_000 };
  const LIVE_STATE = { taskId: "t", containerRowId: "row-1", dockerId: "docker-1" } as const;
  const STAGED = "b".repeat(40);
  const TREE = "7".repeat(40);
  const PUBLISHED = "c".repeat(40);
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
    const taskId = await insertCodingTaskAt(tx, store, "pending_verify", {
      ...ASSIGNMENT,
      baseSha: BASE_SHA,
    });
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
    );
    return taskId;
  }

  /** The publish session, whose push prints `pushOutput` and fails when it is set. */
  function session(pushOutput: string | null, onPush: () => Promise<void> = async () => {}) {
    const commands: string[][] = [];
    const fake = fakeCodingSandbox(async (cmd) => {
      commands.push([...cmd]);
      if (cmd.includes("push")) {
        await onPush();
        return fakeExecHandle(pushOutput === null ? {} : { stderr: pushOutput, exitCode: 1 });
      }
      if (cmd.includes("commit-tree")) return fakeExecHandle({ stdout: `${PUBLISHED}\n` });
      if (cmd.includes("refs/cogmo/staged")) {
        return fakeExecHandle({ stdout: `${STAGED}\n${TREE}\n` });
      }
      return fakeExecHandle(cmd.includes("rev-parse") ? { stdout: `${"9".repeat(40)}\n` } : {});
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
        secretsStore: identitySecrets(),
        askpassBaseDir: "/askpass",
      },
    };
  }

  const args = (taskId: string) => ({
    taskId,
    token: TOKEN,
    state: LIVE_STATE,
    stagedSha: STAGED,
  });
  const row = async (taskId: string) =>
    expectDefined(await tx((trx) => store.getTask(trx, taskId)), "the task");

  it("records the pushed commit with its tree under the run's claim", async () => {
    const taskId = await verifyingTask();

    const published = await publishTree(session(null).deps, args(taskId), BOUNDS);

    expect(expectOk(published)).toEqual({ branchSha: PUBLISHED });
    expect(await row(taskId)).toMatchObject({
      status: "verifying",
      publishedCommit: { commitSha: PUBLISHED, treeSha: TREE },
    });
  });

  it.each([
    { output: "fatal: Authentication failed", reason: "auth_failed" },
    {
      output:
        " ! [remote rejected] x -> cogmo/t (pre-receive hook declined)\nerror: failed to push some refs to 'https://example.com/r.git'",
      reason: "push_failed",
    },
    { output: " ! [rejected] x -> cogmo/t (non-fast-forward)", reason: "branch_conflict" },
    { output: "fatal: Could not resolve host", reason: "push_failed" },
  ] as const)("a refused push fails the task $reason", async ({ output, reason }) => {
    const taskId = await verifyingTask();

    const published = await publishTree(session(output).deps, args(taskId), BOUNDS);

    expect(published._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason });
    expect(await row(taskId)).toMatchObject({
      status: "failed",
      failureReason: reason,
      publishedCommit: null,
    });
  });

  it.each([
    { command: "fetch", output: "fatal: Authentication failed", reason: "auth_failed" },
    { command: "fetch", output: "fatal: couldn't find remote ref", reason: "push_failed" },
    { command: "ls-remote", output: "fatal: Authentication failed", reason: "auth_failed" },
    { command: "ls-remote", output: "fatal: Could not resolve host", reason: "push_failed" },
  ] as const)(
    "a $command from the remote that fails ends the task $reason, pushing nothing",
    async ({ command, output, reason }) => {
      const taskId = await verifyingTask();
      await tx((trx) =>
        command === "fetch"
          ? store.setOwnedTaskFields(trx, taskId, TOKEN, {
              publishedCommit: { commitSha: PUBLISHED, treeSha: TREE },
            })
          : store.setOwnedTaskFields(trx, taskId, TOKEN, { worktreeAssignment: ASSIGNMENT }),
      );
      const s = session(null);
      const run = expectDefined(
        await s.fake.sandbox.tryResumeByTaskId(taskId),
        "the session",
      ).execStreaming;
      const answer = expectDefined(vi.mocked(run).getMockImplementation(), "the session's answers");
      vi.mocked(run).mockImplementation(async (cmd, opts) =>
        cmd.includes(command) && cmd.includes("https://github.com/example/fixture.git")
          ? fakeExecHandle({ stderr: output, exitCode: 128 })
          : answer(cmd, opts),
      );

      const published = await publishTree(s.deps, args(taskId), BOUNDS);

      expect(published._unsafeUnwrapErr()).toEqual({ kind: "recorded", reason });
      expect(s.commands.some((cmd) => cmd.includes("push"))).toBe(false);
    },
  );

  it("returns the run's exit when the task ended under the push", async () => {
    const taskId = await verifyingTask();
    const s = session(null, async () => {
      await tx((trx) => store.cancelTaskIfActive(trx, taskId, "user_cancelled"));
    });

    const published = await publishTree(s.deps, args(taskId), BOUNDS);

    expect(published._unsafeUnwrapErr()).toEqual({
      kind: "left",
      via: "ended",
      status: "cancelled",
    });
    expect((await row(taskId)).publishedCommit).toBeNull();
  });

  it("runs nothing without the GitHub identity", async () => {
    const taskId = await verifyingTask();
    const s = session(null);
    s.deps.secretsStore.getSecret.mockResolvedValue(undefined);

    const published = await publishTree(s.deps, args(taskId), BOUNDS);

    expect(published._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "credentials_unavailable",
    });
    expect(s.commands).toEqual([]);
  });

  it("runs nothing in a container this process did not start", async () => {
    const taskId = await verifyingTask();
    const s = session(null);
    s.fake.setResumable(false);

    const published = await publishTree(s.deps, args(taskId), BOUNDS);

    expect(published._unsafeUnwrapErr()).toEqual({
      kind: "recorded",
      reason: "sandbox_not_released",
    });
    expect(s.commands).toEqual([]);
  });
});
