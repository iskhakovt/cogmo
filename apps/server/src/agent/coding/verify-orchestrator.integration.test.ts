/**
 * `coding-task-verify` with its real activities on the dev server, against
 * the file's database:
 * - **Real `git push`** to a Gitea container: the askpass helper hands the
 *   PAT to git over HTTPS, and the commit is signed with a real key.
 * - **A scoped octokit fake** for the PR calls (`pulls.list`, `create`,
 *   `get`): Gitea's API is not GitHub's. A created PR's head is the branch's
 *   tip on Gitea.
 * - **A host-exec sandbox**: the "container" runs `git` and `bash` on the
 *   host, each path its spec mounts mapped to the host's.
 *
 * Pins: a passing suite pushes, opens the PR and parks at `pr_open` with its
 * events owed; a failing one fails the task, pushes nothing and salvages the
 * tree; a Cancel during the suite stops it within the watch's poll; a skill
 * draft's seeded task goes from `queued` to `pr_open`, over scripted sessions.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import type { Octokit } from "@octokit/rest";
import { sql as dsql, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { err, ok } from "neverthrow";
import postgres from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import * as schema from "../../db/schemas.js";
import { type Transactor, transactor } from "../../db/transactor.js";
import { cleanupAskpass } from "../../sandbox/askpass.js";
import type {
  ExecStreamingHandle,
  SandboxClient,
  SandboxSession,
  SandboxSessionState,
  SessionSpec,
} from "../../sandbox/index.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import {
  type GitHubIdentity,
  gitHubIdentitySecretName,
  serializeGitHubIdentity,
} from "../../secrets/github.js";
import { generateSshKeyPair } from "../../secrets/ssh-keygen.js";
import type { SecretsStore } from "../../secrets/store/index.js";
import {
  buildCodingTaskCliDoneEvent,
  buildCodingTaskPlanApprovedEvent,
  buildCodingTaskStartEvent,
} from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents } from "../../temporal/store/schema.js";
import { type FlowHarness, startFlowHarness, until } from "../../temporal/test/harness.js";
import { assertKind, expectDefined, expectOk } from "../../test/assertions.js";
import { idlePresubmitDeps, parkCodingTaskAt } from "../../test/coding-fixtures.js";
import {
  createGiteaRepo,
  deleteGiteaBranch,
  GITEA_USER,
  giteaBranchSha,
  initGitea,
  type StartedGitea,
  startGiteaContainer,
} from "../../test/gitea.js";
import { fileDatabaseUrl } from "../../test/integration-file.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import { admitCodingTask } from "./admit-coding-task.js";
import type { CodingBackend, CodingEvent } from "./backend.js";
import { GITHUB_REQUEST_TIMEOUT_MS } from "./github-budgets.js";
import { NULL_EXECUTE_STREAM, NULL_PLAN_STREAM } from "./progress-stream.js";
import type { PublishTreeDeps } from "./publish-tree.js";
import { DrizzleCodingStore } from "./store/index.js";
import { codingTasks } from "./store/schema.js";
import { type CodingTaskActivityDeps, createCodingTaskActivities } from "./task-activities.js";
import { codingTaskFunctions } from "./task-functions.js";
import { TASK_WATCH_INTERVAL_MS } from "./task-watch.js";
import type { TeardownDeps } from "./teardown.js";
import { PRESUBMIT_FIX_PASSES } from "./types.js";

const execFileP = promisify(execFile);

const GITEA_REPO = "fixture";
const GITEA_DEFAULT_BRANCH = "main";

let giteaContainer: StartedTestContainer | undefined;
let gitea: StartedGitea;
let giteaPat: string;
let flow: FlowHarness;
let pg: ReturnType<typeof postgres>;
let runInTx: Transactor;
const store = new DrizzleCodingStore();
const HOST_ASKPASS_BASE = mkdtempSync(join(tmpdir(), "cogmo-int-askpass-"));
const SCRATCH_ROOT = mkdtempSync(join(tmpdir(), "cogmo-int-scratch-"));

const WORKTREES_DIR = mkdtempSync(join(tmpdir(), "cogmo-int-worktrees-"));

/** The author's sessions, for the one test that plans and executes. */
const backend = mock<CodingBackend>();

async function* session(...events: CodingEvent[]): AsyncIterable<CodingEvent> {
  yield* events;
}

/** The test's worktree and scratch root; the sandbox and the deps read them per call. */
let worktreePath: string;
let workspaceRoot: string;

// --- Octokit scoped fake ─────────────────────────────────────────────

interface FakePr {
  number: number;
  head: string;
  sha: string;
  base: string;
}

/** PR bodies `pulls.create` received, for the test to read. */
const createdBodies: Array<Record<string, unknown>> = [];
let prs: FakePr[] = [];

function fakeOctokit(): Octokit {
  const view = (pr: FakePr) => ({
    number: pr.number,
    html_url: `https://github.example/${GITEA_USER}/${GITEA_REPO}/pull/${pr.number}`,
    created_at: "2026-12-21T10:00:00Z",
    head: { ref: pr.head, sha: pr.sha, repo: { full_name: `${GITEA_USER}/${GITEA_REPO}` } },
    base: { ref: pr.base, repo: { full_name: `${GITEA_USER}/${GITEA_REPO}` } },
  });
  const octokit = {
    pulls: {
      list: async (params: { head: string; base: string }) => ({
        data: prs
          .filter((pr) => `${GITEA_USER}:${pr.head}` === params.head && pr.base === params.base)
          .map(view),
      }),
      create: async (params: Record<string, unknown> & { head: string; base: string }) => {
        createdBodies.push(params);
        const sha = expectDefined(
          await giteaBranchSha(gitea, GITEA_REPO, params.head),
          "the pushed branch",
        );
        const pr = { number: prs.length + 1, head: params.head, sha, base: params.base };
        prs = [...prs, pr];
        return { data: view(pr) };
      },
      get: async (params: { pull_number: number }) => ({
        data: view(
          expectDefined(
            prs.find((pr) => pr.number === params.pull_number),
            "the PR",
          ),
        ),
      }),
    },
  };
  // A partial client: only the three calls the verify run makes.
  return octokit as unknown as Octokit;
}

// --- Host-exec sandbox ───────────────────────────────────────────────

/** Each task's abort times, as the sandbox's execs saw their signal. */
const aborts = new Map<string, number>();
/** The tasks whose suite command an exec has started. */
const suites = new Set<string>();
/** Each task's `containers` row, for a run that stores its container's id. */
const containerRows = new Map<string, string>();

function hostSandbox(): SandboxClient {
  const live = new Map<string, SessionSpec>();
  const rewrite = (s: string, spec: SessionSpec) => {
    const mount = spec.scratch?.find((m) => m.containerPath === s);
    if (mount !== undefined) return mount.hostPath;
    if (s === "/workspace" && spec.worktree !== undefined) return spec.worktree.hostPath;
    return spec.askpass === undefined
      ? s
      : s.split(spec.askpass.containerDir).join(spec.askpass.hostDir);
  };
  const handle = (spec: SessionSpec): SandboxSession => ({
    state: {
      taskId: spec.taskId,
      containerRowId: containerRows.get(spec.taskId) ?? `row-${spec.taskId}`,
      dockerId: `docker-${spec.taskId}`,
    },
    exec: async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
      wallTimeSeconds: 0,
      truncated: false,
    }),
    execStreaming: async (cmd, execOpts) => {
      const env: Record<string, string> = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            (entry): entry is [string, string] => entry[1] !== undefined,
          ),
        ),
        ...Object.fromEntries(
          Object.entries({ ...spec.env, ...execOpts?.env }).map(([k, v]) => [k, rewrite(v, spec)]),
        ),
      };
      const args = cmd.map((a) => rewrite(a, spec));
      const cwd = rewrite(execOpts?.workingDir ?? "/workspace", spec);
      const signal = execOpts?.signal;
      if (spec.worktree?.hostPath !== worktreePath) suites.add(spec.taskId);
      signal?.addEventListener("abort", () => aborts.set(spec.taskId, Date.now()), { once: true });
      const exited = execFileP(args[0] ?? "", args.slice(1), {
        cwd,
        env,
        ...(signal !== undefined && { signal }),
      }).then(
        (r) => ({ stdout: r.stdout, stderr: r.stderr, exitCode: 0 as number | null }),
        (
          e: NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string },
        ) => ({
          stdout: e.stdout ?? "",
          stderr: e.stderr ?? String(e),
          exitCode: signal?.aborted ? null : typeof e.code === "number" ? e.code : 1,
        }),
      );
      const settled = await exited;
      const result: ExecStreamingHandle = {
        stdout: Readable.from([Buffer.from(settled.stdout)]),
        stderr: Readable.from([Buffer.from(settled.stderr)]),
        exited: Promise.resolve(
          settled.exitCode === null
            ? err({ kind: "disposed" } as const)
            : ok({ exitCode: settled.exitCode }),
        ),
        wait: async () => ({ exitCode: settled.exitCode ?? 1 }),
        dispose: async () => {},
      };
      return result;
    },
  });
  return {
    healthCheck: async () => ({ ok: true, runtime: "runc" }),
    reconcileCrashedInstances: async () => ({ orphansReaped: 0 }),
    ensureImagePresent: vi.fn(async () => {}),
    create: vi.fn(async (spec: SessionSpec) => {
      // The helper names the askpass dir by its container path; on the host
      // it must read the host's.
      if (spec.askpass) {
        const helperPath = `${spec.askpass.hostDir}/helper`;
        const original = readFileSync(helperPath, "utf8");
        writeFileSync(
          helperPath,
          original.split(spec.askpass.containerDir).join(spec.askpass.hostDir),
          {
            mode: 0o700,
          },
        );
      }
      live.set(spec.taskId, spec);
      return handle(spec);
    }),
    resume: vi.fn(async (state: SandboxSessionState) =>
      handle(expectDefined(live.get(state.taskId), "the live container")),
    ),
    tryResumeByTaskId: vi.fn(async (taskId: string) => {
      const spec = live.get(taskId);
      return spec === undefined ? null : handle(spec);
    }),
    delete: vi.fn(async () => {}),
    // As the supervisor's: the task's askpass dir goes with its containers.
    deleteByTaskId: vi.fn(async (taskId: string) => {
      live.delete(taskId);
      cleanupAskpass({ baseDir: HOST_ASKPASS_BASE, rootTaskId: taskId });
    }),
    shutdown: async () => {},
  };
}

// --- Setup ───────────────────────────────────────────────────────────

const secrets = new Map<string, string>();
const secretsStore = mock<SecretsStore>();
secretsStore.getSecret.mockImplementation(async (_tx, name: string) => secrets.get(name));

beforeAll(async () => {
  giteaContainer = await startGiteaContainer();
  gitea = await initGitea(giteaContainer);
  giteaPat = gitea.token;
  await createGiteaRepo(gitea, { name: GITEA_REPO, autoInit: true, defaultBranch: "main" });
  const keys = generateSshKeyPair("cogmo-test@integration");
  const identity: GitHubIdentity = {
    pat: giteaPat,
    sshPrivateKey: keys.privateKey,
    sshPublicKey: keys.publicKey,
    login: GITEA_USER,
    id: "1",
  };
  secrets.set(gitHubIdentitySecretName("default"), serializeGitHubIdentity(identity));
  secrets.set("claude_code_oauth_token", "sk-test-claude-code-oauth-token");

  pg = postgres(fileDatabaseUrl(), { max: 4 });
  runInTx = transactor(drizzle(pg, { schema }));
  const deps: CodingTaskActivityDeps &
    Pick<TeardownDeps, "salvageScratchGitDir"> &
    Pick<PublishTreeDeps, "publishScratchGitDir"> = {
    runInTx,
    store,
    owedEvents: new DrizzleOwedEventStore(),
    relay: { wake: vi.fn<() => Promise<void>>().mockResolvedValue(undefined) },
    planStream: () => NULL_PLAN_STREAM,
    executeStream: () => NULL_EXECUTE_STREAM,
    sandbox: hostSandbox(),
    backend,
    secretsStore,
    devbaseImage: "ignored",
    defaultResourceLimits: { cpus: 1, memory_bytes: 1 << 30, pids: 64 },
    taskTtlMs: 60_000,
    worktreesDir: WORKTREES_DIR,
    askpassBaseDir: HOST_ASKPASS_BASE,
    presubmit: idlePresubmitDeps(),
    octokitFactory: fakeOctokit,
    githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
    // The "container" is the host: the scratch repos go in the test's own
    // directory.
    publishScratchGitDir: join(SCRATCH_ROOT, "publish.git"),
    salvageScratchGitDir: join(SCRATCH_ROOT, "scratch.git"),
  };
  flow = await startFlowHarness(codingTaskFunctions(), FLOW_CAPS, {
    activities: { ...createCodingTaskActivities(deps) },
  });
}, 180_000);

afterAll(async () => {
  await flow?.close();
  await pg?.end();
  if (giteaContainer) await giteaContainer.stop();
  rmSync(HOST_ASKPASS_BASE, { recursive: true, force: true });
  rmSync(SCRATCH_ROOT, { recursive: true, force: true });
  rmSync(WORKTREES_DIR, { recursive: true, force: true });
});

const remoteUrl = () => `${gitea.url}/${GITEA_USER}/${GITEA_REPO}.git`;
const authedUrl = () => remoteUrl().replace("://", `://${GITEA_USER}:${giteaPat}@`);

beforeEach(async () => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "cogmo-int-wt-"));
  worktreePath = join(workspaceRoot, "fixture");
  await execFileP("git", ["clone", "--quiet", authedUrl(), worktreePath]);
  await execFileP("git", ["-C", worktreePath, "config", "user.email", "test@example.com"]);
  await execFileP("git", ["-C", worktreePath, "config", "user.name", "test"]);
  // The remote Cogmo sees carries no credentials: askpass provides them.
  await execFileP("git", ["-C", worktreePath, "remote", "set-url", "origin", remoteUrl()]);
});

afterEach(() => {
  rmSync(workspaceRoot, { recursive: true, force: true });
});

/** A task parked at `pending_verify` on a fresh branch of the worktree. */
async function seedTask(verifyCommand: string): Promise<{ taskId: string; branch: string }> {
  const task = await runInTx(async (tx) => {
    const repo = await store
      .insertRepo(tx, {
        name: `fixture-${randomBytes(4).toString("hex")}`,
        localPath: worktreePath,
        defaultBranch: GITEA_DEFAULT_BRANCH,
        remoteUrl: remoteUrl(),
        devcontainer: null,
        allowedBackends: ["claude"],
        verifyCommand,
        authorRunsCode: true,
        verifyInstallCommand: null,
        taskTokenBudget: 200_000,
        taskWallTimeSeconds: 1800,
        maxConcurrentTasks: 1,
        verifyTimeoutSeconds: 120,
      })
      .then(expectOk);
    return store.insertTask(tx, {
      repoId: repo.id,
      goal: "integration test fixture goal",
      triggerSource: "user",
      backend: "claude",
    });
  });
  const branch = `cogmo/${task.id}`;
  await execFileP("git", ["-C", worktreePath, "checkout", "-q", "-b", branch]);
  const { stdout: head } = await execFileP("git", ["-C", worktreePath, "rev-parse", "HEAD"]);
  await parkCodingTaskAt(runInTx, store, task.id, "planning");
  await runInTx((tx) =>
    store.setTaskWorktreeAssignment(tx, task.id, {
      type: "host-path",
      branch,
      worktreePath,
      baseSha: head.trim(),
    }),
  );
  await runInTx((tx) => store.setTaskPlan(tx, task.id, "1. add a file\n2. verify"));
  await parkCodingTaskAt(runInTx, store, task.id, "pending_verify");
  return { taskId: task.id, branch };
}

/** Emit the task's `cli-done` for `fixPass`, and the verify run's workflow id. */
async function startVerify(taskId: string, fixPass = 0): Promise<string> {
  const event = buildCodingTaskCliDoneEvent({ taskId, fixPass });
  (await flow.dispatcher.emit([event]))._unsafeUnwrap();
  const workflowId = `coding-task-verify:${event.id}`;
  await until(async () => {
    try {
      await flow.temporal.client.workflow.getHandle(workflowId).describe();
      return true;
    } catch {
      return false;
    }
  }, 15_000);
  return workflowId;
}

/** The names of the events the task's transactions owe, in order. */
async function owedNames(taskId: string): Promise<string[]> {
  const rows = await runInTx((tx) =>
    tx
      .select({ name: dsql<string>`${owedEvents.event}->>'name'` })
      .from(owedEvents)
      .where(eq(dsql`${owedEvents.event}->'data'->>'taskId'`, taskId))
      .orderBy(owedEvents.id),
  );
  return rows.map((r) => r.name);
}

describe("the verify run's real activities: gitea and a scoped octokit", () => {
  it("a passing suite pushes the branch, opens the PR and parks at pr_open", async () => {
    writeFileSync(join(worktreePath, "TASK.md"), "fixture change\n");
    // The suite's own writes stay out of what is published.
    const { taskId, branch } = await seedTask("test -f TASK.md && touch FROM-SUITE.md");
    await execFileP("git", ["-C", worktreePath, "add", "."]);

    const workflowId = await startVerify(taskId);
    expect(await flow.temporal.client.workflow.getHandle(workflowId).result()).toBe("pr_open");

    const pushedSha = await giteaBranchSha(gitea, GITEA_REPO, branch);
    expect(pushedSha).not.toBeNull();
    expect(createdBodies.at(-1)).toMatchObject({
      owner: GITEA_USER,
      repo: GITEA_REPO,
      head: branch,
      base: GITEA_DEFAULT_BRANCH,
      title: expect.stringMatching(/integration test fixture goal/),
    });
    expect(createdBodies.at(-1)).not.toHaveProperty("draft");
    const row = await runInTx((tx) => store.getTask(tx, taskId));
    expect(row?.status).toBe("pr_open");
    expect(row?.prMetadata).toMatchObject({ number: prs.length, branchSha: pushedSha });
    expect(row?.verifyOutput).not.toBeNull();
    expect(row?.publishedCommit?.commitSha).toBe(pushedSha);
    expect(await owedNames(taskId)).toEqual(["coding/task/pr-opened"]);
    const { stdout: files } = await execFileP("git", [
      "-C",
      worktreePath,
      "ls-tree",
      "--name-only",
      expectDefined(row?.publishedCommit, "the published commit").treeSha,
    ]);
    expect(files.split("\n")).toContain("TASK.md");
    expect(files).not.toContain("FROM-SUITE.md");
    expect(existsSync(`${worktreePath}.verify`)).toBe(false);

    await deleteGiteaBranch(gitea, GITEA_REPO, branch);
  }, 120_000);

  it("a failing suite hands the task back with its output, and the fix pass's verify publishes", async () => {
    const { taskId, branch } = await seedTask("test -f FIXED.md || { echo no fix; exit 7; }");
    writeFileSync(join(worktreePath, "TASK.md"), "work\n");
    const result = (id: string) => flow.temporal.client.workflow.getHandle(id).result();

    expect(await result(await startVerify(taskId))).toBe("pending_fix");

    const parked = expectDefined(await runInTx((tx) => store.getTask(tx, taskId)), "the task");
    expect(parked).toMatchObject({
      status: "pending_fix",
      presubmitFixPasses: 1,
      verifyOutput: null,
      publishedCommit: null,
      verifyFindings: {
        fixPass: 0,
        reason: "verify_failed",
        output: expect.stringMatching(/^exit 7\n\nno fix\n/),
      },
    });
    expect(await giteaBranchSha(gitea, GITEA_REPO, branch)).toBeNull();
    expect(await owedNames(taskId)).toEqual(["coding/task/presubmit-refused"]);

    // The fix pass: a session's change in the worktree the hand-back kept.
    writeFileSync(join(worktreePath, "FIXED.md"), "fixed\n");
    for (const [from, to] of [
      ["pending_fix", "executing"],
      ["executing", "pending_verify"],
    ] as const) {
      const moved = await runInTx((tx) => store.transitionTaskStatus(tx, taskId, from, to));
      expect(moved.kind).toBe("transitioned");
    }

    expect(await result(await startVerify(taskId, 1))).toBe("pr_open");
    const head = expectDefined(await giteaBranchSha(gitea, GITEA_REPO, branch), "the branch");
    expect((await runInTx((tx) => store.getTask(tx, taskId)))?.publishedCommit?.commitSha).toBe(
      head,
    );
  }, 120_000);

  it("a failing suite with no pass left fails the task, pushes nothing and salvages the tree", async () => {
    const { taskId, branch } = await seedTask("exit 7");
    await runInTx((tx) =>
      tx
        .update(codingTasks)
        .set({ presubmitFixPasses: PRESUBMIT_FIX_PASSES })
        .where(eq(codingTasks.id, taskId)),
    );
    writeFileSync(join(worktreePath, "IN-PROGRESS.md"), "unfinished\n");
    const created = createdBodies.length;

    const workflowId = await startVerify(taskId, PRESUBMIT_FIX_PASSES);
    expect(await flow.temporal.client.workflow.getHandle(workflowId).result()).toBe("failed");

    const row = expectDefined(await runInTx((tx) => store.getTask(tx, taskId)), "the task");
    expect(row.status).toBe("failed");
    expect(row.failureReason).toBe("verify_failed");
    expect(row.failureDetail).toMatch(/^exit 7\n/);
    expect(await giteaBranchSha(gitea, GITEA_REPO, branch)).toBeNull();
    expect(createdBodies).toHaveLength(created);
    expect(await owedNames(taskId)).toEqual(["coding/task/failed"]);

    // The salvage pushed the staged commit under the WIP ref; the tree stays for the clean-up.
    const wipRef = `refs/cogmo-wip/${taskId}`;
    const { stdout: remote } = await execFileP("git", ["ls-remote", authedUrl(), wipRef]);
    expect(remote.trim()).toMatch(new RegExp(`^[0-9a-f]{40}\\t${wipRef}$`));
    const check = join(workspaceRoot, "check.git");
    await execFileP("git", ["init", "--bare", "--quiet", check]);
    await execFileP("git", [
      "--git-dir",
      check,
      "fetch",
      "--quiet",
      authedUrl(),
      `${wipRef}:${wipRef}`,
    ]);
    const { stdout: subject } = await execFileP("git", [
      "--git-dir",
      check,
      "log",
      "-1",
      "--format=%s",
      wipRef,
    ]);
    expect(subject.trim()).toBe(`staged: ${taskId}`);
    const { stdout: files } = await execFileP("git", [
      "--git-dir",
      check,
      "show",
      "--name-only",
      "--format=",
      wipRef,
    ]);
    expect(files).toContain("IN-PROGRESS.md");
    expect(existsSync(worktreePath)).toBe(true);
  }, 120_000);

  it("a draft's seeded task publishes the earlier attempt's skill on a main the remote lacks", async () => {
    const local = join(workspaceRoot, "local.git");
    const git = async (cwd: string, ...args: string[]) =>
      (await execFileP("git", ["-C", cwd, ...args])).stdout.trim();
    const commit = async (path: string, text: string) => {
      mkdirSync(dirname(join(worktreePath, path)), { recursive: true });
      writeFileSync(join(worktreePath, path), text);
      await git(worktreePath, "add", ".");
      await git(worktreePath, "-c", "commit.gpgsign=false", "commit", "-q", "-m", path);
      return git(worktreePath, "rev-parse", "HEAD");
    };
    // An earlier attempt's commit, then a deploy only the local `main` has.
    await git(worktreePath, "checkout", "-q", "-b", "attempt");
    const seedSha = await commit("skills/echo/skill.py", "attempt 1\n");
    await git(worktreePath, "checkout", "-q", "main");
    const localMain = await commit("skills/other/skill.py", "deployed\n");
    await execFileP("git", ["clone", "-q", "--bare", "--single-branch", worktreePath, local]);
    await git(local, "fetch", "-q", worktreePath, "attempt:refs/cogmo-draft/t1");

    const draftId = "019e0df3-be2c-78b2-a392-c19ef36d1ff4";
    const admitted = await runInTx(async (tx) => {
      const repo = await store
        .insertRepo(tx, {
          name: `seeded-${randomBytes(4).toString("hex")}`,
          localPath: local,
          defaultBranch: GITEA_DEFAULT_BRANCH,
          remoteUrl: remoteUrl(),
          devcontainer: null,
          allowedBackends: ["claude"],
          verifyCommand: "grep -q 'attempt 1' skills/echo/skill.py && test -f skills/echo/fix.py",
          authorRunsCode: false,
          verifyInstallCommand: null,
          taskTokenBudget: 200_000,
          taskWallTimeSeconds: 1800,
          maxConcurrentTasks: 1,
          verifyTimeoutSeconds: 120,
        })
        .then(expectOk);
      return admitCodingTask(
        tx,
        { store, owedEvents: new DrizzleOwedEventStore() },
        {
          repo,
          goal: "write the echo skill",
          source: {
            kind: "skill_draft",
            draftId,
            seed: {
              from: { commitSha: seedSha, path: "skills/echo" },
              findings: ["ruff: E501"],
            },
          },
          idempotencyKey: `skill-draft:${draftId}:1:0`,
        },
      );
    });
    assertKind(admitted, "admitted");
    const taskId = admitted.task.id;
    const container = await runInTx(async (tx) =>
      new DrizzleSandboxStore().insertContainer(tx, {
        dockerId: `docker-${taskId}`,
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "ignored",
        runtime: "runc",
        labels: {
          "cogmo.managed": "true",
          "cogmo.instance": "test",
          "cogmo.root_task": taskId,
          "cogmo.parent": "",
          "cogmo.depth": "0",
        },
        resourceLimits: { cpus: 1, memory_bytes: 1 << 30, pids: 64 },
        ttlExpiresAt: new Date(Date.now() + 3_600_000),
        instanceId: (await insertSandboxInstance(tx, { host: "test", pid: 1 })).id,
      }),
    );
    containerRows.set(taskId, container.id);
    const row = async () =>
      expectDefined(await runInTx((tx) => store.getTask(tx, taskId)), "the task");
    const complete = { kind: "complete", exitCode: 0, isError: false } as const;
    backend.plan.mockImplementation(({ task }) => {
      expect(task.seed?.findings).toBe("ruff: E501");
      return session(
        { kind: "session_started", sessionId: "s1" },
        { kind: "plan_ready", plan: "1. fix it" },
        complete,
      );
    });
    backend.execute.mockImplementation(({ task }) => {
      const assignment = expectDefined(task.worktreeAssignment, "the assignment");
      if (assignment.type !== "host-path") throw new Error("expected a host path");
      writeFileSync(join(assignment.worktreePath, "skills/echo/fix.py"), "fix\n");
      return session(complete);
    });

    // The relay is a stub, so the test sends what each run owes.
    const send = async (event: Parameters<typeof flow.dispatcher.emit>[0][number]) => {
      (await flow.dispatcher.emit([event]))._unsafeUnwrap();
    };
    await send(buildCodingTaskStartEvent({ taskId }));
    await until(async () => (await row()).planApprovedAt !== null, 30_000);
    const approvedAt = expectDefined((await row()).planApprovedAt, "the approval").toISOString();
    await send(buildCodingTaskPlanApprovedEvent({ taskId, approvedAt }));
    await until(async () => (await row()).status === "pending_verify", 30_000);
    expect(await flow.temporal.client.workflow.getHandle(await startVerify(taskId)).result()).toBe(
      "pr_open",
    );

    const branch = `draft/${taskId}`;
    const published = expectDefined((await row()).publishedCommit, "the published commit");
    expect(await giteaBranchSha(gitea, GITEA_REPO, branch)).toBe(published.commitSha);
    await git(worktreePath, "fetch", "-q", authedUrl(), branch);
    // One commit on the local `main`: the seed's own is in nobody's history.
    expect(await git(worktreePath, "rev-parse", "FETCH_HEAD^@")).toBe(localMain);
    expect(await git(worktreePath, "diff", "--name-only", localMain, "FETCH_HEAD")).toBe(
      "skills/echo/fix.py\nskills/echo/skill.py",
    );
  }, 120_000);

  it("a Cancel during the suite stops it within the watch's poll", async () => {
    const { taskId } = await seedTask("sleep 120");
    const workflowId = await startVerify(taskId);
    const handle = flow.temporal.client.workflow.getHandle(workflowId);
    await until(() => suites.has(taskId), 30_000);

    const cancelledAt = Date.now();
    await runInTx((tx) => store.cancelTaskIfActive(tx, taskId, "user_cancelled"));

    expect(await handle.result()).toBe("ended");
    const abortedAt = expectDefined(aborts.get(taskId), "the suite's abort");
    expect(abortedAt - cancelledAt).toBeLessThan(TASK_WATCH_INTERVAL_MS + 2_000);
    const row = await runInTx((tx) => store.getTask(tx, taskId));
    expect(row?.status).toBe("cancelled");
    expect(row?.verifyOutput).toBeNull();
  }, 120_000);
});
