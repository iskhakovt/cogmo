/// <reference path="../../../test/vitest.d.ts" />

/**
 * Runs `ClaudeCodeBackend` against the real `claude` binary baked into
 * `cogmo-devbase:test`, with `/v1/messages` proxied through llmock for
 * record/replay. CLI-side behavior changes — including any future
 * regression to the plan-mode control_request wedge — surface here even
 * without a fresh recording, because the actual binary is re-deriving
 * its stream-json output from the captured API conversation each time.
 *
 * Record: `RECORD=1 ANTHROPIC_API_KEY=… pnpm test:integration <this file>`.
 * Under rootless Docker, also set `COGMO_TEST_HOST_ADDRESS` to a host
 * address the containers can reach (its LAN or tailnet address).
 * Replay (CI default): free. Image-presence gate: run
 * `VERSION=test docker buildx bake --load devbase` locally, or rely on
 * the Container E2E workflow's bake step in CI.
 */

import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transactor } from "../../db/index.js";
import { LABEL_INSTANCE, LABEL_MANAGED } from "../../sandbox/labels.js";
import { DrizzleSandboxStore } from "../../sandbox/store/index.js";
import { LocalDockerSandboxClient } from "../../sandbox/supervisor.js";
import type { ResourceLimits } from "../../sandbox/types.js";
import { InMemoryVolumeNameLock } from "../../sandbox/volume-name-lock.js";
import { assertKind, expectDefined } from "../../test/assertions.js";
import {
  imagePresent,
  llmockUrlForContainer,
  removeIgnoringNotFound,
  resolveContainerHost,
} from "../../test/container-host.js";
import { createTestDatabase } from "../../test/pglite.js";
import { insertSandboxInstance } from "../../test/sandbox-instance.js";
import { runTeardown, type TeardownStep } from "../../test/teardown.js";
import type { CodingEvent } from "./backend.js";
import { ClaudeCodeBackend } from "./claude.js";
import type { CodingRepoRow, CodingTaskRow } from "./store/index.js";

const DEVBASE_IMAGE = "ghcr.io/iskhakovt/cogmo-devbase:test";

const RESOURCE_LIMITS: ResourceLimits = {
  cpus: 1.0,
  memory_bytes: 512 * 1024 * 1024,
  pids: 256,
};

let tx: Transactor;
let closeDb: (() => Promise<void>) | undefined;
let store: DrizzleSandboxStore;
let docker: Docker;
let skipReason: string | null = null;
/** Where the task container reaches llmock; set once `beforeAll` finds the suite can run. */
let hostAddress: string | null = null;
let workspaceTmp: string | null = null;
const plantedWorkspaces: string[] = [];
const sandboxes: LocalDockerSandboxClient[] = [];
const homeVolumes: string[] = [];
const testFileInstanceIds: string[] = [];

beforeAll(async () => {
  docker = new Docker();
  try {
    await docker.ping();
  } catch (err) {
    throw new Error(
      `Docker daemon unreachable — claude-cli integration test requires Docker. ${(err as Error).message}`,
    );
  }

  // `exposeHostPort` would be the portable answer but maps only containers
  // Testcontainers creates, and these come from the supervisor via dockerode.
  const host = await resolveContainerHost(docker);
  if ("skip" in host) {
    skipReason = host.skip;
    return;
  }
  if (!(await imagePresent(docker, DEVBASE_IMAGE))) {
    skipReason = `${DEVBASE_IMAGE} not present`;
    return;
  }
  hostAddress = host.hostAddress;

  ({ tx, close: closeDb } = await createTestDatabase());
  store = new DrizzleSandboxStore();

  workspaceTmp = plantWorkspace();
}, 60_000);

afterAll(async () => {
  // `beforeAll` throws on an unreachable daemon before assigning closeDb, and a
  // teardown that called it would mask that error with a TypeError.
  const close = closeDb;
  if (skipReason || !close) return;
  // Every step runs whatever an earlier one did; the failures are reported
  // together at the end.
  await runTeardown([
    ...sandboxes.map((s, i): TeardownStep => [`sandbox ${i}`, async () => s.shutdown()]),
    ...testFileInstanceIds.map(
      (instanceId): TeardownStep => [
        `containers of ${instanceId}`,
        async () => {
          const leftover = await docker.listContainers({
            all: true,
            filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${instanceId}`] },
          });
          await runTeardown(
            leftover.map(
              (c): TeardownStep => [
                `container ${c.Id}`,
                () =>
                  removeIgnoringNotFound(() => docker.getContainer(c.Id).remove({ force: true })),
              ],
            ),
          );
        },
      ],
    ),
    ...homeVolumes.map(
      (v): TeardownStep => [
        `volume ${v}`,
        () => removeIgnoringNotFound(() => docker.getVolume(v).remove({ force: true })),
      ],
    ),
    ...plantedWorkspaces.map(
      (w): TeardownStep => [
        `workspace ${w}`,
        async () => rmSync(w, { recursive: true, force: true }),
      ],
    ),
    ["database", close],
  ]);
});

/**
 * A workspace holding greet.ts. The model needs something concrete to plan
 * against: an empty directory makes it bail without producing a plan, which
 * would pass a looser test trivially. `afterAll` removes it.
 */
function plantWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), "cogmo-claude-cli-it-"));
  plantedWorkspaces.push(workspace);
  writeFileSync(
    join(workspace, "greet.ts"),
    `export function greet(name: string): string {\n  return \`Hello, \${name}!\`;\n}\n`,
  );
  // `mkdtempSync` creates the directory 0700, and the CLI runs as the image's
  // `vscode` user (uid 1000), which is only the directory's owner when the
  // test's uid happens to match. To anyone else the workspace reads as empty.
  chmodSync(workspace, 0o777);
  chmodSync(join(workspace, "greet.ts"), 0o666);
  return workspace;
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function llmockUrl(): string {
  return llmockUrlForContainer(expectDefined(hostAddress, "host address (beforeAll skipped?)"));
}

async function bootSandbox(): Promise<{ sandbox: LocalDockerSandboxClient; instanceId: string }> {
  const inst = await tx((trx) =>
    insertSandboxInstance(trx, { host: "test-host", pid: process.pid }),
  );
  testFileInstanceIds.push(inst.id);
  const sandbox = await LocalDockerSandboxClient.create({
    volumeNameLock: new InMemoryVolumeNameLock(),
    docker,
    store,
    runInTx: tx,
    instanceId: inst.id,
  });
  sandboxes.push(sandbox);
  return { sandbox, instanceId: inst.id };
}

const repo: CodingRepoRow = {
  id: "00000000-0000-7000-8000-000000000001",
  name: "cogmo",
  localPath: "/workspace",
  defaultBranch: "main",
  remoteUrl: "git@github.com:test/cogmo.git",
  devcontainer: null,
  allowedBackends: ["claude"],
  verifyCommand: "echo verify",
  authorRunsCode: true,
  verifyInstallCommand: null,
  taskTokenBudget: 100_000,
  taskWallTimeSeconds: 600,
  maxConcurrentTasks: 1,
  identityName: "default",
  verifyTimeoutSeconds: 600,
  createdAt: new Date(),
};

function makeTask(taskId: string): CodingTaskRow {
  return {
    id: taskId,
    repoId: repo.id,
    conversationId: null,
    profileId: null,
    origin: null,
    // Pointed at the planted greet.ts so the model has something concrete
    // to plan against — empty workspaces make the model bail without a plan.
    goal: "Read /workspace/greet.ts. Plan a single change: add a JSDoc comment to the greet function describing what it returns. Keep the plan to one short paragraph.",
    triggerSource: "user",
    triggerRef: null,
    backend: "claude",
    worktreeAssignment: {
      type: "host-path",
      branch: "cogmo/cli-integration",
      worktreePath: "/workspace",
    },
    sessionId: null,
    containerId: null,
    plan: null,
    planApprovedAt: null,
    prMetadata: null,
    publishedCommit: null,
    verifyFindings: null,
    seed: null,
    installRetryAt: null,
    status: "queued",
    failureReason: null,
    failureDetail: null,
    usageResetsAt: null,
    resourceUsage: null,
    idempotencyKey: null,
    claimedByRunId: null,
    presubmitVerdict: null,
    presubmitFixPasses: 0,
    verifyOutput: null,
    createdAt: new Date(),
  };
}

const REFUSING_API_PORT = 8099;

/** An API on the container's own loopback that refuses every message with a 429 and the headers in `argv[1]`. */
const REFUSING_API = `
const headers = JSON.parse(process.argv[1]);
const body = JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Refused." } });
require("node:http")
  .createServer((req, res) => {
    req.resume();
    const message = req.method === "POST" && req.url.startsWith("/v1/messages");
    res.writeHead(message ? 429 : 404, { "content-type": "application/json", ...(message && headers) });
    res.end(body);
  })
  .listen(${REFUSING_API_PORT}, "127.0.0.1");
`;

/** The headers a spent subscription window's 429 carries. */
function usageLimitHeaders(resetSeconds: number): Record<string, string> {
  return {
    "anthropic-ratelimit-unified-status": "rejected",
    "anthropic-ratelimit-unified-reset": String(resetSeconds),
    "anthropic-ratelimit-unified-representative-claim": "five_hour",
  };
}

describe("ClaudeCodeBackend against cogmo-devbase:test", () => {
  it(
    "plan flow runs the real CLI to completion with a plan of the planted file",
    async (ctx) => {
      if (skipReason) {
        ctx.skip(skipReason);
        return;
      }
      const { sandbox } = await bootSandbox();
      const homeVolume = uniqueName("cogmo-task-home");
      homeVolumes.push(homeVolume);
      const taskId = "019e5000-0000-7000-8000-000000000001";

      const baseUrl = llmockUrl();
      const startedAt = Date.now();

      if (!workspaceTmp) throw new Error("workspaceTmp not initialized — beforeAll skipped?");

      const session = await sandbox.create({
        taskId,
        worktree: { hostPath: workspaceTmp },
        homeVolume: { volumeName: homeVolume },
        image: DEVBASE_IMAGE,
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 5 * 60_000),
        network: "bridge",
        dockerSocket: true,
        env: {
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "sk-ant-fake",
          ANTHROPIC_MODEL: "claude-haiku-4-5-20251001",
          // Extended thinking carries signed payloads that llmock's
          // SSE-to-fixture collapse doesn't round-trip byte-for-byte; the
          // CLI's next-turn replay then 400s on "Invalid signature in
          // thinking block". Disabling at the source keeps the proxy
          // happy.
          MAX_THINKING_TOKENS: "0",
        },
      });

      // The model plans against greet.ts. A workspace the CLI's user can't read
      // looks empty to it, which only a recording shows; a replay passes anyway.
      const readable = await session.exec(["test", "-r", "/workspace/greet.ts"]);
      expect(readable.exitCode, "greet.ts is unreadable inside the container").toBe(0);

      const events: CodingEvent[] = [];
      try {
        for await (const event of new ClaudeCodeBackend({ model: "opus" }).plan({
          task: makeTask(taskId),
          repo,
          container: session,
        })) {
          events.push(event);
        }
      } finally {
        await sandbox.deleteByTaskId(taskId);
      }

      const elapsedMs = Date.now() - startedAt;
      const kinds = events.map((e) => e.kind);

      // The wrapper closes stdin immediately after writing the prompt;
      // the CLI's 5-min idle timer would throw a timed_out `ExecError` out of
      // the for-await loop if stdin EOF stopped propagating cleanly, so
      // reaching this point proves the shutdown contract is intact.
      expect(kinds).toContain("session_started");
      expect(kinds).toContain("complete");

      // Wedge-regression bound. Healthy replay finishes well under a
      // minute; sitting on the CLI's 5-min idle backstop would report as
      // a slow CI build under the outer `6 * 60_000` only. Pinning to
      // 4 min keeps the failure mode "wedge detected", not "CI was slow".
      expect(elapsedMs).toBeLessThan(4 * 60_000);

      // The plan must be about greet.ts. Without this the test would pass
      // against a model that never read the workspace (the workspace-empty
      // failure case). It arrives as the turn's text: the CLI offers
      // `ExitPlanMode` in `-p` mode only alongside `--permission-prompt-tool`,
      // which `claude.ts` doesn't pass.
      const toolCalls = events.filter((e) => e.kind === "tool_call").map((e) => e.tool);
      expect(toolCalls).toContain("Read");
      const planReady = events.find((e) => e.kind === "plan_ready");
      assertKind(planReady, "plan_ready");
      expect(planReady.plan).toContain("greet");

      console.log(`claude-cli plan-mode events (${elapsedMs}ms): ${kinds.join(" → ")}`);
    },
    // CLI's 5-min idle cap is the wedge-regression backstop; outer
    // timeout sits above that so a wedge fails as a real test timeout
    // rather than the CLI's internal timer. 6 min absorbs CI cold-start
    // + image pull + the actual plan run.
    6 * 60_000,
  );

  // Execute-mode shutdown contract: `claude --resume <sid>` must honour
  // the same stdin-EOF shutdown signal as plan mode and emit `complete`
  // without sitting on the 5-min idle timer. Plan runs first to mint a
  // real session id; execute resumes it. Both phases run against
  // recorded llmock fixtures — re-record with `RECORD=1` if the CLI
  // version bumps and the request bodies drift.
  it(
    "execute flow resumes a real session and completes without wedging on close-stdin",
    async (ctx) => {
      if (skipReason) {
        ctx.skip(skipReason);
        return;
      }
      const { sandbox } = await bootSandbox();
      const homeVolume = uniqueName("cogmo-task-home");
      homeVolumes.push(homeVolume);
      const taskId = "019e5000-0000-7000-8000-000000000002";

      const baseUrl = llmockUrl();

      if (!workspaceTmp) throw new Error("workspaceTmp not initialized — beforeAll skipped?");

      const session = await sandbox.create({
        taskId,
        worktree: { hostPath: workspaceTmp },
        homeVolume: { volumeName: homeVolume },
        image: DEVBASE_IMAGE,
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 5 * 60_000),
        network: "bridge",
        dockerSocket: true,
        env: {
          ANTHROPIC_BASE_URL: baseUrl,
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "sk-ant-fake",
          ANTHROPIC_MODEL: "claude-haiku-4-5-20251001",
          MAX_THINKING_TOKENS: "0",
        },
      });

      // Plan phase first to mint a session id. The CLI persists the
      // session under the home volume, which the execute leg resumes
      // by pointing `--resume` at the captured id.
      const backend = new ClaudeCodeBackend({ model: "opus" });
      let sessionId: string | undefined;
      const planEvents: CodingEvent[] = [];
      try {
        for await (const event of backend.plan({
          task: makeTask(taskId),
          repo,
          container: session,
        })) {
          planEvents.push(event);
          if (event.kind === "session_started") sessionId = event.sessionId;
        }
      } finally {
        // Keep the sandbox alive for the execute leg — only sweep on test
        // teardown via the `afterAll` instance-id cleanup.
      }
      if (!sessionId) throw new Error("plan phase did not emit session_started");

      const executeTask = { ...makeTask(taskId), sessionId };
      const startedAt = Date.now();
      const executeEvents: CodingEvent[] = [];
      try {
        for await (const event of backend.execute(
          { task: executeTask, repo, container: session },
          sessionId,
        )) {
          executeEvents.push(event);
        }
      } finally {
        await sandbox.deleteByTaskId(taskId);
      }

      const elapsedMs = Date.now() - startedAt;
      const kinds = executeEvents.map((e) => e.kind);

      // Same shutdown-contract pin as the plan test: reaching this point
      // proves stdin EOF propagated and the CLI didn't sit on its idle
      // timer. session_started fires from `--resume`'s init event.
      expect(kinds).toContain("session_started");
      expect(kinds).toContain("complete");

      // Wedge-regression bound. See the plan test for the rationale —
      // 4 min stays well under the CLI's 5-min idle backstop.
      expect(elapsedMs).toBeLessThan(4 * 60_000);

      // Execute mode should emit at least one tool_call against the
      // planted greet.ts — even a trivial JSDoc addition routes
      // through Read + Edit.
      const toolCalls = executeEvents.filter((e) => e.kind === "tool_call").map((e) => e.tool);
      expect(toolCalls.length).toBeGreaterThan(0);

      console.log(`claude-cli execute-mode events (${elapsedMs}ms): ${kinds.join(" → ")}`);
    },
    6 * 60_000,
  );

  /** A sandbox whose CLI resolves its own model: no `ANTHROPIC_MODEL`, which outranks every setting. */
  async function sandboxResolvingModel(taskId: string, workspace: string) {
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const session = await sandbox.create({
      taskId,
      worktree: { hostPath: workspace },
      homeVolume: { volumeName: homeVolume },
      image: DEVBASE_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 5 * 60_000),
      network: "bridge",
      dockerSocket: true,
      env: {
        ANTHROPIC_BASE_URL: llmockUrl(),
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "sk-ant-fake",
        MAX_THINKING_TOKENS: "0",
      },
    });
    return { sandbox, session };
  }

  async function collect(events: AsyncIterable<CodingEvent>): Promise<CodingEvent[]> {
    const collected: CodingEvent[] = [];
    for await (const event of events) collected.push(event);
    return collected;
  }

  // A recording is keyed by the model of its request, so a session on any
  // other model than the recorded one misses the cassette and fails the test.
  it(
    "a session planned on Sonnet resumes on the configured Opus",
    async (ctx) => {
      if (skipReason) {
        ctx.skip(skipReason);
        return;
      }
      const workspace = plantWorkspace();
      const taskId = "019e5000-0000-7000-8000-000000000003";
      const { sandbox, session } = await sandboxResolvingModel(taskId, workspace);
      try {
        const base = makeTask(taskId);
        // The CLI names a plan file at random, so a recorded write to one can't replay.
        const task = {
          ...base,
          goal: `${base.goal} Give the plan only in your reply; don't write a plan file.`,
        };
        const planned = await collect(
          new ClaudeCodeBackend({ model: "claude-sonnet-5-5" }).plan({
            task,
            repo,
            container: session,
          }),
        );
        const started = planned.find((e) => e.kind === "session_started");
        assertKind(started, "session_started");
        expect(planned.some((e) => e.kind === "plan_ready")).toBe(true);
        expect(planned.at(-1)).toMatchObject({ kind: "complete", exitCode: 0, isError: false });

        const executed = await collect(
          new ClaudeCodeBackend({ model: "opus" }).execute(
            { task: { ...task, sessionId: started.sessionId }, repo, container: session },
            started.sessionId,
          ),
        );
        expect(executed.at(-1)).toMatchObject({ kind: "complete", exitCode: 0, isError: false });
        expect(readFileSync(join(workspace, "greet.ts"), "utf8")).toContain("/**");
      } finally {
        await sandbox.deleteByTaskId(taskId);
      }
    },
    6 * 60_000,
  );

  it(
    "the repo's own Claude settings outrank the configured model",
    async (ctx) => {
      if (skipReason) {
        ctx.skip(skipReason);
        return;
      }
      const workspace = plantWorkspace();
      const taskId = "019e5000-0000-7000-8000-000000000004";
      mkdirSync(join(workspace, ".claude"));
      writeFileSync(
        join(workspace, ".claude", "settings.json"),
        JSON.stringify({ model: "claude-haiku-4-5-20251001" }),
      );
      const { sandbox, session } = await sandboxResolvingModel(taskId, workspace);
      try {
        const events = await collect(
          new ClaudeCodeBackend({ model: "opus" }).plan({
            task: makeTask(taskId),
            repo,
            container: session,
          }),
        );
        expect(events.at(-1)).toMatchObject({ kind: "complete", exitCode: 0, isError: false });
      } finally {
        await sandbox.deleteByTaskId(taskId);
      }
    },
    6 * 60_000,
  );

  // The parser reads a usage limit from fields the CLI derives from the API's
  // headers. No recording holds a refusal, so the CLI gets one from a server
  // of its own, and the session needs no account and no network.
  const resetSeconds = Math.floor(Date.now() / 1000) + 3600;
  it.for([
    {
      name: "a 429 with a spent window's headers is a usage limit with its reset",
      taskId: "019e5000-0000-7000-8000-000000000005",
      headers: usageLimitHeaders(resetSeconds),
      usageLimit: { resetsAt: new Date(resetSeconds * 1000) },
    },
    {
      name: "a 429 without them is no usage limit",
      taskId: "019e5000-0000-7000-8000-000000000006",
      headers: {},
      usageLimit: undefined,
    },
  ])("$name", { timeout: 2 * 60_000 }, async ({ taskId, headers, usageLimit }, ctx) => {
    if (skipReason) {
      ctx.skip(skipReason);
      return;
    }
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const session = await sandbox.create({
      taskId,
      worktree: { hostPath: plantWorkspace() },
      homeVolume: { volumeName: homeVolume },
      image: DEVBASE_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 5 * 60_000),
      network: "none",
      dockerSocket: false,
      env: {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${REFUSING_API_PORT}`,
        // The CLI reads the headers only for a subscription's token.
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-fake",
        // A refusal that names no limit is retried for minutes otherwise.
        CLAUDE_CODE_MAX_RETRIES: "0",
      },
    });
    try {
      const served = await session.exec([
        "bash",
        "-c",
        `node -e "$0" "$1" > /dev/null 2>&1 &
curl -s -o /dev/null --retry 50 --retry-delay 0 --retry-connrefused http://127.0.0.1:${REFUSING_API_PORT}/`,
        REFUSING_API,
        JSON.stringify(headers),
      ]);
      expect(served.exitCode, served.stderr).toBe(0);

      const events = await collect(
        new ClaudeCodeBackend({ model: "opus" }).plan({
          task: makeTask(taskId),
          repo,
          container: session,
        }),
      );

      const complete = events.at(-1);
      assertKind(complete, "complete");
      expect(complete).toMatchObject({ exitCode: 1, isError: true });
      expect(complete.usageLimit).toEqual(usageLimit);
    } finally {
      await sandbox.deleteByTaskId(taskId);
    }
  });
});
