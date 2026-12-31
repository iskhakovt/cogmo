/// <reference path="../../../test/vitest.d.ts" />

/**
 * What a task's code can reach in the verify run's sessions, on the real
 * supervisor and the devbase image: the author's environment, the task's home
 * volume and the host's askpass dir each hold a marker, and the suite, a test
 * file the task wrote, looks for them in its environment, its processes and
 * every path it can read (design/coding-delegation.md → Tests without
 * credentials). The skills repo's install and verify commands then run on the
 * release's toolchain with the image's uv, which fetches from PyPI in the
 * stage session alone. The clean-up of ended tasks checks a clone in a session
 * of its own, against a remote the test serves.
 *
 * Runs when `SANDBOX_RUNTIME=runc`, as the Container E2E workflow sets it.
 */

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { eq } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { askpassMaterialsFor } from "../../sandbox/askpass.js";
import {
  LocalDockerSandboxClient,
  type SandboxSession,
  type SandboxSessionState,
} from "../../sandbox/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import { InMemoryVolumeNameLock } from "../../sandbox/volume-name-lock.js";
import { generateSshKeyPair } from "../../secrets/ssh-keygen.js";
import {
  findSkillsRuntimeDir,
  SKILLS_INSTALL_COMMAND,
  SKILLS_VERIFY_COMMAND,
} from "../../skills/toolchain.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import {
  FIXTURE_IDENTITY,
  identitySecrets,
  insertCodingTaskAt,
} from "../../test/coding-fixtures.js";
import {
  type ContainerHost,
  imagePresent,
  removeIgnoringNotFound,
  resolveContainerHost,
} from "../../test/container-host.js";
import { createTestDatabase } from "../../test/pglite.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import { buildTaskImage, DEVBASE_IMAGE } from "../../test/task-image.js";
import { runTeardown } from "../../test/teardown.js";
import { cleanCodingLeftover } from "./clean-coding-leftover.js";
import { createTaskSandbox } from "./create-task-sandbox.js";
import { stageTree } from "./stage-tree.js";
import { DrizzleCodingStore } from "./store/index.js";
import { DrizzleCodingLeftoverStore } from "./store/leftovers.js";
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
const MARKERS = `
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

async function containerHost(docker: Docker): Promise<ContainerHost> {
  const host = await resolveContainerHost(docker);
  if ("skip" in host) throw new Error(host.skip);
  return host;
}

/** Serves the repositories under `dir` over `git://`, on a port of the kernel's choosing. */
async function serveGit(dir: string): Promise<{ port: number; stop: () => void }> {
  const server = createServer((socket) => {
    const child = spawn("git", ["daemon", "--inetd", "--export-all", `--base-path=${dir}`, dir]);
    child.stdin.on("error", () => socket.destroy());
    socket.on("error", () => child.kill());
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
  });
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return { port: address.port, stop: () => server.close() };
}

/** Succeeds when a session reaches PyPI. */
const REACHES_OUT = "curl -sS --max-time 15 -o /dev/null https://pypi.org/simple/idna/";

/** Passes in a session with only a loopback, no Docker API and what the install command left. */
const OFFLINE = `
set -u
[ "$(cat "$COGMO_VERIFY_CACHE/dependency")" = fetched ] || { echo "nothing was installed"; exit 1; }
[ "$(ls /sys/class/net)" = lo ] || { echo "the session has a network"; exit 1; }
if ${REACHES_OUT}; then echo "PyPI answers"; exit 1; fi
if [ -S /var/run/docker.sock ] || [ -n "\${DOCKER_HOST:-}" ]; then echo "the Docker API is mounted"; exit 1; fi
`;

/** A repo whose suite keeps its network, and one whose suite gets none. Both search for the markers. */
const PLAIN = {
  commands: { verifyCommand: "bash markers.sh", verifyInstallCommand: null },
  changes: { "markers.sh": MARKERS },
};
const INSTALLED = {
  commands: {
    verifyCommand: "bash markers.sh && bash offline.sh",
    verifyInstallCommand: 'echo fetched > "$COGMO_VERIFY_CACHE/dependency"',
  },
  changes: { "markers.sh": MARKERS, "offline.sh": OFFLINE },
};

/** A skill as an author with no shell leaves it: no lockfile, laid out by hand. */
const SKILL_WITH_DEPENDENCY = {
  "skills/echo/SKILL.md": `---
name: echo
description: Encodes a host name.
tier: container
dependencies:
  - "idna==3.10"
---

# Echo
`,
  "skills/echo/skill.py": `import idna
from pydantic import BaseModel

from cogmo_ctx import Ctx


class Input(BaseModel):
    host: str


class Output(BaseModel):
    host: str


def encoded(host: str) -> str:
    return idna.encode( host ).decode()


async def run(inputs: Input, ctx: Ctx) -> Output:
    return Output(host=encoded(inputs.host))
`,
  "skills/echo/test_skill.py": `from skill import encoded


def test_it_encodes_a_host() -> None:
    assert encoded("bücher.example") == "xn--bcher-kva.example"
`,
};

/** The toolchain as its commit writes it to the skills repo. */
function copyToolchain(worktree: string): void {
  const runtimeDir = findSkillsRuntimeDir(import.meta.url);
  const filter = (path: string) =>
    !/(^|\/)(\.venv|__pycache__|\.ruff_cache|\.pytest_cache)$/.test(path);
  cpSync(join(runtimeDir, "toolchain"), worktree, { recursive: true, filter });
  cpSync(join(runtimeDir, "src/cogmo_ctx"), join(worktree, ".cogmo/cogmo_ctx"), {
    recursive: true,
    filter,
  });
}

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

  /**
   * A task at `executing` whose worktree on the host has `base` committed and
   * `changes` not, in a repo with the `commands` given.
   */
  async function executingTask(
    name: string,
    base: (worktree: string) => void,
    changes: Readonly<Record<string, string>>,
    commands: { verifyCommand: string; verifyInstallCommand: string | null },
  ): Promise<{ taskId: string; worktree: string }> {
    const worktree = join(root, name);
    mkdirSync(worktree);
    const git = (...args: string[]) => execFileP("git", ["-C", worktree, ...args]);
    await git("init", "--quiet", "--initial-branch=main");
    base(worktree);
    await git("add", "-A");
    await git(
      ...["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"],
      ...["commit", "--quiet", "-m", "base"],
    );
    const { stdout: baseSha } = await git("rev-parse", "HEAD");
    for (const [path, text] of Object.entries(changes)) {
      mkdirSync(dirname(join(worktree, path)), { recursive: true });
      writeFileSync(join(worktree, path), text);
    }
    const taskId = await insertCodingTaskAt(tx, store, "executing", {
      type: "host-path",
      branch: "cogmo/t",
      worktreePath: worktree,
      baseSha: baseSha.trim(),
    });
    taskIds.push(taskId);
    await db.update(codingRepos).set(commands);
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

  it.each([
    { repo: "with no install command", name: "markers", ...PLAIN },
    { repo: "with an install command", name: "installed", ...INSTALLED },
  ])(
    "shows the author's markers to no session that runs the code of a repo $repo",
    async ({ name, commands, changes }) => {
      const d = deps();
      const { taskId, worktree } = await executingTask(
        name,
        (dir) => writeFileSync(join(dir, "README.md"), "hello\n"),
        changes,
        commands,
      );

      const author = await createTaskSandbox(
        d,
        { taskId, token: "coding-task-execute:x@run-1", phase: "execute" },
        LIVE,
      );
      expectOk(author);
      const authorSession = await live(taskId);
      // The search finds what the author's session holds, so a pass below means absence.
      await sh(authorSession, `echo ${HOME_MARKER} > ~/credentials`);
      const inAuthor = await sh(authorSession, "cd /workspace && bash markers.sh");
      expect(inAuthor.exitCode).toBe(1);
      expect(inAuthor.stdout).toContain("found in the environment");
      expect(inAuthor.stdout).toContain("credentials");

      await toVerifying(taskId);
      const owner = { taskId, token: TOKEN };
      const stage = expectOk(await createTaskSandbox(d, { ...owner, phase: "stage" }, LIVE));
      const inStage = await sh(await live(taskId), "cd /workspace && bash markers.sh");
      expect(inStage).toMatchObject({ exitCode: 0, stdout: "" });
      expect((await sh(await live(taskId), "test -S /var/run/docker.sock")).exitCode).toBe(1);
      // The offline suite's own probe, so its pass there means no network.
      expect((await sh(await live(taskId), REACHES_OUT)).exitCode).toBe(0);
      expect(expectOk(await stageTree(d, { ...owner, state: stage, fixPass: 0 }, BOUNDS))).toEqual({
        sha: expect.stringMatching(/^[0-9a-f]{40}$/),
      });

      const suite = expectOk(await createTaskSandbox(d, { ...owner, phase: "suite" }, LIVE));
      // As an earlier publish of the task would leave it.
      const askpass = askpassMaterialsFor(d.askpassBaseDir, taskId);
      mkdirSync(askpass.hostDir, { recursive: true });
      writeFileSync(join(askpass.hostDir, "pat"), PAT);
      await suitePasses(d, owner, suite);

      // What the suite wrote stays in the scratch tree.
      await sh(await live(taskId), "echo planted > /workspace/PLANTED && touch ~/PLANTED");
      expect(existsSync(join(worktree, "PLANTED"))).toBe(false);

      expectOk(await createTaskSandbox(d, { ...owner, phase: "publish" }, LIVE));
      const publish = await live(taskId);
      expect((await sh(publish, "touch /workspace/x")).stderr).toMatch(/read-only/i);
      expect((await sh(publish, "cat /tmp/cogmo-askpass/pat")).stdout.trim()).toBe(PAT);
      expect((await sh(publish, "env")).stdout).not.toContain(CLAUDE_TOKEN);
      expect((await sh(publish, "ls -a /workspace ~")).stdout).not.toContain("PLANTED");
    },
    300_000,
  );

  it("prepares a skill with a dependency and runs its suite with no network", async () => {
    const d = deps();
    const { taskId, worktree } = await executingTask(
      "skills",
      copyToolchain,
      SKILL_WITH_DEPENDENCY,
      { verifyCommand: SKILLS_VERIFY_COMMAND, verifyInstallCommand: SKILLS_INSTALL_COMMAND },
    );
    await toVerifying(taskId);
    const owner = { taskId, token: TOKEN };

    const stage = expectOk(await createTaskSandbox(d, { ...owner, phase: "stage" }, LIVE));
    const staged = await stageTree(d, { ...owner, state: stage, fixPass: 0 }, BOUNDS);
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(staged.isOk(), row?.failureDetail ?? "").toBe(true);
    expect(expectOk(staged), row?.verifyFindings?.output).not.toBe("hand_back");
    expect(readFileSync(join(worktree, "skills/echo/requirements.lock"), "utf8")).toContain(
      "idna==3.10 ",
    );

    const suite = expectOk(await createTaskSandbox(d, { ...owner, phase: "suite" }, LIVE));
    await suitePasses(d, owner, suite);
  }, 600_000);

  it("waits for an index out of reach, and charges a dependency it lacks to the author", async () => {
    const d = deps();
    const refused = "export HTTPS_PROXY=http://127.0.0.1:9";
    const { taskId } = await executingTask(
      "unreachable",
      copyToolchain,
      {
        ...SKILL_WITH_DEPENDENCY,
        "skills/echo/SKILL.md": SKILL_WITH_DEPENDENCY["skills/echo/SKILL.md"].replace(
          "idna==3.10",
          "idna==0.0.0",
        ),
      },
      {
        verifyCommand: SKILLS_VERIFY_COMMAND,
        verifyInstallCommand: `${refused}\n${SKILLS_INSTALL_COMMAND}`,
      },
    );
    await toVerifying(taskId);
    const owner = { taskId, token: TOKEN };
    const stage = async () => {
      const state = expectOk(await createTaskSandbox(d, { ...owner, phase: "stage" }, LIVE));
      return stageTree(d, { ...owner, state, fixPass: 0, retryInSeconds: 120 }, BOUNDS);
    };

    expect(expectOk(await stage())).toBe("unavailable");

    await db.update(codingRepos).set({ verifyInstallCommand: SKILLS_INSTALL_COMMAND });
    expect(expectOk(await stage())).toBe("hand_back");
    const row = await tx((trx) => store.getTask(trx, taskId));
    expect(row?.verifyFindings?.output).toContain("the dependencies do not resolve to wheels");
  }, 600_000);

  it("checks an ended task's clone in a container: a published one goes, one with a stash stays", async () => {
    const { hostAddress } = await containerHost(docker);
    const seed = join(root, "seed");
    const git = (cwd: string, ...args: string[]) =>
      execFileP("git", [
        ...["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com"],
        ...["-c", "commit.gpgsign=false", ...args],
      ]);
    mkdirSync(seed);
    await git(seed, "init", "--quiet", "--initial-branch=main");
    writeFileSync(join(seed, "README.md"), "hello\n");
    await git(seed, "add", "-A");
    await git(seed, "commit", "--quiet", "-m", "base");
    await git(root, "clone", "--quiet", "--bare", seed, join(root, "served", "remote.git"));
    const served = await serveGit(join(root, "served"));
    try {
      const d = {
        ...deps(),
        leftovers: new DrizzleCodingLeftoverStore(),
        worktreesDir: join(root, "worktrees"),
        githubRequestTimeoutMs: 1_000,
      };
      const ended = async (): Promise<{ taskId: string; clone: string }> => {
        const taskId = await insertCodingTaskAt(tx, store, "failed", {
          type: "host-path",
          branch: "cogmo/t",
          worktreePath: "/placeholder",
        });
        taskIds.push(taskId);
        const task = expectDefined(await tx((trx) => store.getTask(trx, taskId)), "task");
        const repo = expectDefined(await tx((trx) => store.getRepoById(trx, task.repoId)), "repo");
        const clone = join(d.worktreesDir, repo.name, taskId);
        await git(root, "clone", "--quiet", join(root, "served", "remote.git"), clone);
        await db
          .update(codingRepos)
          .set({ remoteUrl: `git://${hostAddress}:${served.port}/remote.git` })
          .where(eq(codingRepos.id, repo.id));
        await db
          .update(codingTasks)
          .set({
            worktreeAssignment: { type: "host-path", branch: "cogmo/t", worktreePath: clone },
          })
          .where(eq(codingTasks.id, taskId));
        return { taskId, clone };
      };
      const published = await ended();
      const stashed = await ended();
      writeFileSync(join(stashed.clone, "README.md"), "half done\n");
      await git(stashed.clone, "stash");
      await tx((trx) => d.leftovers.openForEndedTasks(trx, new Date()));
      const clean = (taskId: string) => cleanCodingLeftover(d, { taskId, now: new Date() }, LIVE);

      expect(await clean(published.taskId)).toBe("removed");
      expect(await clean(stashed.taskId)).toBe("kept");
      expect(existsSync(published.clone)).toBe(false);
      expect(existsSync(stashed.clone)).toBe(true);
      expect(await sandbox.tryResumeByTaskId(stashed.taskId)).toBeNull();
    } finally {
      served.stop();
    }
  }, 300_000);

  /** Runs the task's verify command in its suite session and expects it to pass. */
  async function suitePasses(
    d: ReturnType<typeof deps>,
    owner: { taskId: string; token: string },
    state: SandboxSessionState,
  ): Promise<void> {
    const verified = await runVerify(
      d,
      { ...owner, state, timeoutSeconds: 300, fixPass: 0 },
      BOUNDS,
    );
    const row = await tx((trx) => store.getTask(trx, owner.taskId));
    expect(verified.isOk(), row?.failureDetail ?? "").toBe(true);
    expect(expectOk(verified), row?.verifyFindings?.output).toBe("passed");
  }
});
