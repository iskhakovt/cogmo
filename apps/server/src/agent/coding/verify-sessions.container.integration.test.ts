/// <reference path="../../../test/vitest.d.ts" />

/**
 * What a task's code can reach in the verify run's sessions, on the real
 * supervisor and the devbase image: the author's environment, the task's home
 * volume and the host's askpass dir each hold a marker, and the suite, a test
 * file the task wrote, looks for them in its environment, its processes and
 * every path it can read (design/coding-delegation.md → Tests without
 * credentials).
 *
 * Runs when `SANDBOX_RUNTIME=runc`, as the Container E2E workflow sets it.
 */

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { askpassMaterialsFor } from "../../sandbox/askpass.js";
import { LocalDockerSandboxClient, type SandboxSession } from "../../sandbox/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import { InMemoryVolumeNameLock } from "../../sandbox/volume-name-lock.js";
import { generateSshKeyPair } from "../../secrets/ssh-keygen.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  FIXTURE_IDENTITY,
  identitySecrets,
  insertCodingTaskAt,
} from "../../test/coding-fixtures.js";
import { imagePresent, removeIgnoringNotFound } from "../../test/container-host.js";
import { createTestDatabase } from "../../test/pglite.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import { buildTaskImage, DEVBASE_IMAGE } from "../../test/task-image.js";
import { runTeardown } from "../../test/teardown.js";
import { createTaskSandbox } from "./create-task-sandbox.js";
import { stageTree } from "./stage-tree.js";
import { DrizzleCodingStore } from "./store/index.js";
import { codingRepos, codingTasks } from "./store/schema.js";
import { runVerify } from "./verify-stage.js";

const execFileP = promisify(execFile);

const SHOULD_RUN = process.env.SANDBOX_RUNTIME === "runc";
const TASK_IMAGE = `cogmo-verify-sessions-task:${process.pid}`;
const TOKEN = "coding-task-verify:cli-done-t@run-1";
const LIVE = new AbortController().signal;
const BOUNDS = { cancellation: LIVE, intervalMs: 3_600_000 };

/** Split where the test file names them, so the search never finds itself. */
const CLAUDE_TOKEN = "marker-claude-token";
const HOME_MARKER = "marker-home-volume";
const PAT = "marker-github-pat";

/**
 * The task's test file: fails on any marker, or on a session it should not be
 * in. `/proc/*` covers each process's environment; `grep` skips `/proc` and
 * `/sys`, whose files don't end.
 */
const SUITE = `
set -u
marker="marker""-"
found=0
if env | grep -q "$marker"; then echo "found in the environment"; found=1; fi
for f in /proc/[0-9]*/environ /proc/[0-9]*/cmdline; do
  if tr '\\0' '\\n' < "$f" 2>/dev/null | grep -q "$marker"; then echo "found in $f"; found=1; fi
done
hits=$(grep -rlIs --exclude-dir=proc --exclude-dir=sys "$marker""\\(claude\\|github\\|home\\)" /tmp /home /workspace /cogmo-verify /run /root 2>/dev/null)
if [ -n "$hits" ]; then echo "found in $hits"; found=1; fi
if [ -e /tmp/cogmo-askpass ]; then echo "the askpass dir is mounted"; found=1; fi
exit $found
`;

describe.skipIf(!SHOULD_RUN)("the verify run's sessions (runc on a rootless daemon)", () => {
  const docker = new Docker();
  const store = new DrizzleCodingStore();
  let db: Database;
  let tx: Transactor;
  let close: () => Promise<void>;
  let sandbox: LocalDockerSandboxClient;
  let root: string;
  const taskIds: string[] = [];

  beforeAll(async () => {
    if (!(await imagePresent(docker, DEVBASE_IMAGE))) throw new Error(`${DEVBASE_IMAGE} missing`);
    await buildTaskImage(docker, TASK_IMAGE, true);
    ({ db, tx, close } = await createTestDatabase());
    root = mkdtempSync(join(tmpdir(), "cogmo-verify-sessions-"));
    const inst = await tx((trx) =>
      insertSandboxInstance(trx, { host: "test-host", pid: process.pid }),
    );
    sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store: new DrizzleSandboxStore(),
      runInTx: tx,
      instanceId: inst.id,
      askpassBaseDir: join(root, "askpass"),
    });
  }, 300_000);

  afterAll(async () => {
    await runTeardown([
      ...taskIds.map((id) => [`task ${id}`, () => sandbox.deleteByTaskId(id)] as const),
      ["sandbox", async () => sandbox?.shutdown()],
      ...taskIds.map(
        (id) =>
          [
            `volume of ${id}`,
            () =>
              removeIgnoringNotFound(() =>
                docker.getVolume(`cogmo-task-home-${id}`).remove({ force: true }),
              ),
          ] as const,
      ),
      [
        "image",
        () => removeIgnoringNotFound(() => docker.getImage(TASK_IMAGE).remove({ force: true })),
      ],
      ["files", async () => rmSync(root, { recursive: true, force: true })],
      ["database", async () => close?.()],
    ]);
  }, 120_000);

  function deps() {
    return {
      runInTx: tx,
      store,
      owedEvents: new DrizzleOwedEventStore(),
      relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
      secretsStore: identitySecrets({
        ...FIXTURE_IDENTITY,
        pat: PAT,
        sshPrivateKey: generateSshKeyPair("test@example.com").privateKey,
      }),
      loadCodingSandboxEnv: async () => ok({ CLAUDE_CODE_OAUTH_TOKEN: CLAUDE_TOKEN }),
      sandbox,
      devbaseImage: TASK_IMAGE,
      askpassBaseDir: join(root, "askpass"),
      defaultResourceLimits: { cpus: 1, memory_bytes: 1024 * 1024 * 1024, pids: 256 },
      taskTtlMs: 600_000,
    };
  }

  /** A task at `executing`, its worktree on the host holding `suite.sh`, verified by `bash suite.sh`. */
  async function executingTask(
    name: string,
    suite: string,
  ): Promise<{ taskId: string; worktree: string }> {
    const worktree = join(root, name);
    mkdirSync(worktree);
    const git = (...args: string[]) => execFileP("git", ["-C", worktree, ...args]);
    await git("init", "--quiet", "--initial-branch=main");
    writeFileSync(join(worktree, "README.md"), "hello\n");
    await git("add", "-A");
    await git(
      ...["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"],
      ...["commit", "--quiet", "-m", "base"],
    );
    const { stdout: base } = await git("rev-parse", "HEAD");
    writeFileSync(join(worktree, "suite.sh"), suite);
    const taskId = await insertCodingTaskAt(tx, store, "executing", {
      type: "host-path",
      branch: "cogmo/t",
      worktreePath: worktree,
      baseSha: base.trim(),
    });
    taskIds.push(taskId);
    await db.update(codingRepos).set({ verifyCommand: "bash suite.sh" });
    await claim(taskId, "coding-task-execute:x@run-1");
    return { taskId, worktree };
  }

  async function claim(taskId: string, token: string): Promise<void> {
    await db.update(codingTasks).set({ claimedByRunId: token }).where(eq(codingTasks.id, taskId));
  }

  async function toVerifying(taskId: string): Promise<void> {
    await tx((trx) => store.transitionTaskStatus(trx, taskId, "executing", "pending_verify"));
    await tx((trx) =>
      store.transitionTaskStatus(trx, taskId, "pending_verify", "verifying", { claim: TOKEN }),
    );
  }

  async function live(taskId: string): Promise<SandboxSession> {
    return expectDefined(await sandbox.tryResumeByTaskId(taskId), "the live session");
  }

  const sh = async (session: SandboxSession, script: string) =>
    session.exec(["bash", "-c", script], { timeoutMs: 60_000, idleTimeoutMs: 60_000 });

  it("shows the author's markers to no session that runs the task's code", async () => {
    const d = deps();
    const { taskId, worktree } = await executingTask("markers", SUITE);

    const author = await createTaskSandbox(
      d,
      { taskId, token: "coding-task-execute:x@run-1", phase: "execute" },
      LIVE,
    );
    expectOk(author);
    const authorSession = await live(taskId);
    // The search finds what the author's session holds, so a pass below means absence.
    await sh(authorSession, `echo ${HOME_MARKER} > ~/credentials`);
    const inAuthor = await sh(authorSession, "cd /workspace && bash suite.sh");
    expect(inAuthor.exitCode).toBe(1);
    expect(inAuthor.stdout).toContain("found in the environment");
    expect(inAuthor.stdout).toContain("credentials");

    await toVerifying(taskId);
    const owner = { taskId, token: TOKEN };
    const stage = expectOk(await createTaskSandbox(d, { ...owner, phase: "stage" }, LIVE));
    const inStage = await sh(await live(taskId), "cd /workspace && bash suite.sh");
    expect(inStage).toMatchObject({ exitCode: 0, stdout: "" });
    expect((await sh(await live(taskId), "test -S /var/run/docker.sock")).exitCode).toBe(1);
    expectOk(await stageTree(d, { ...owner, state: stage }, BOUNDS));

    const suite = expectOk(await createTaskSandbox(d, { ...owner, phase: "suite" }, LIVE));
    // As an earlier publish of the task would leave it.
    const askpass = askpassMaterialsFor(d.askpassBaseDir, taskId);
    mkdirSync(askpass.hostDir, { recursive: true });
    writeFileSync(join(askpass.hostDir, "pat"), PAT);
    const verified = await runVerify(d, { ...owner, state: suite, timeoutSeconds: 120 }, BOUNDS);
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(verified.isOk(), row?.failureDetail ?? "").toBe(true);

    // What the suite wrote stays in the scratch tree.
    await sh(await live(taskId), "echo planted > /workspace/PLANTED && touch ~/PLANTED");
    expect(existsSync(join(worktree, "PLANTED"))).toBe(false);

    expectOk(await createTaskSandbox(d, { ...owner, phase: "publish" }, LIVE));
    const publish = await live(taskId);
    expect((await sh(publish, "touch /workspace/x")).stderr).toMatch(/read-only/i);
    expect((await sh(publish, "cat /tmp/cogmo-askpass/pat")).stdout.trim()).toBe(PAT);
    expect((await sh(publish, "env")).stdout).not.toContain(CLAUDE_TOKEN);
    expect((await sh(publish, "ls -a /workspace ~")).stdout).not.toContain("PLANTED");
  }, 300_000);
});
