/// <reference path="../../test/vitest.d.ts" />

/**
 * Skill-authoring e2e — chat -> delegate_coding -> auto-register -> invoke.
 *
 * The single integration that proves: a user asking for a skill in chat
 * results in a new tool the agent can call on the next turn. The coding task
 * runs on `LocalDockerSandboxClient`, in a task container whose `claude` CLI
 * talks to the file's llmock, and pushes to a Gitea remote:
 *
 *   - Only Anthropic `/v1/messages` replays, for the host agent loop and the
 *     in-container CLI alike, from `test/fixtures/recorded/suites/skill-authoring/`.
 *     The CLI's tool calls run for real, so the commit the container pushes
 *     is the one the skills repo's pre-submit judges.
 *   - The task image is `cogmo-devbase:test` run as the test process's uid
 *     (`buildTaskImage`).
 *   - The skills repo's remote is a Gitea container in both modes, reached at
 *     the host address by the test process and the task container alike. A
 *     stub Octokit (`makeStubOctokitFactory`) answers the PR open, so neither
 *     mode reaches GitHub.
 *   - The authored skill's `ctx.http` call is answered in-process by a
 *     stand-in network (`skillCtxHttpOverride`) in both modes, so the suite
 *     never reaches CoinGecko. The skill's allowlist and address checks
 *     still run against what the stand-in answers.
 *
 * Skips unless `cogmo-devbase:test` and `cogmo-skills:test` are on the daemon
 * (`VERSION=test docker buildx bake --load skills devbase`), and on a rootless
 * daemon unless `COGMO_TEST_HOST_ADDRESS` names a host address its containers
 * reach. Container E2E runs it.
 *
 * See `design/testing.md` -> Skill-Authoring Integration for the contract.
 *
 * ## To re-record
 *
 *   1. `ANTHROPIC_API_KEY` in the repo root's `.env`.
 *   2. Delete `test/fixtures/recorded/suites/skill-authoring/`: llmock records
 *      only misses.
 *   3. `RECORD=1 COGMO_TEST_HOST_ADDRESS=<address> SANDBOX_RUNTIME=runc
 *      TESTCONTAINERS_RYUK_DISABLED=true pnpm exec vitest run --project
 *      integration src/test/skill-authoring.integration.test.ts`, from
 *      `apps/server`.
 *   4. Re-run without `RECORD=1` to confirm the replay, and commit the cassette.
 *
 * When to re-record: `design/testing.md` -> Skill-Authoring Integration ->
 * Fixtures.
 */

import { execFile as execFileCb } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket, connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Octokit } from "@octokit/rest";
import Docker from "dockerode";
import { and, desc, eq, ne } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { connect } from "inngest/connect";
import { ok } from "neverthrow";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { codingTasks } from "../agent/coding/store/schema.js";
import { conversations, llmProviders, modelProviders, profiles } from "../agent/store/schema.js";
import * as schema from "../db/schemas.js";
import { transactor } from "../db/transactor.js";
import { type BootstrapOptions, bootstrap } from "../index.js";
import { buildInboundArrivedEvent, directOutbound } from "../inngest/events.js";
import { AnthropicProvider } from "../llm/anthropic.js";
import { logger } from "../logger.js";
import { LocalDockerSandboxClient } from "../sandbox/index.js";
import { LABEL_INSTANCE, LABEL_MANAGED } from "../sandbox/labels.js";
import { DrizzleSandboxStore } from "../sandbox/store/index.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import { deriveMasterKey, encrypt, parseMasterKey, toBase64 } from "../secrets/encryption.js";
import { withGitAskpass } from "../secrets/git-askpass.js";
import { secrets } from "../secrets/store/schema.js";
import { bootstrapSkillsRepo } from "../skills/repo.js";
import { skillRuns, skills } from "../skills/store/schema.js";
import {
  createTemporalWorker,
  productionWorkflowBundle,
  type TemporalWorker,
} from "../temporal/worker.js";
import { channelSessions, channels, inboundMessages } from "../transport/store/schema.js";
import { expectDefined } from "./assertions.js";
import { CASSETTE_CHAT_MODEL, pinOrgProfileToCassetteModel } from "./cassette-model.js";
import {
  type ContainerHost,
  imagePresent,
  llmockUrlForContainer,
  removeIgnoringNotFound,
  resolveContainerHost,
} from "./container-host.js";
import {
  createGiteaRepo,
  GITEA_USER,
  giteaBranchSha,
  initGitea,
  type StartedGitea,
  startGiteaContainer,
} from "./gitea.js";
import { fileDatabaseUrl, fileDefaultUserId, fileLlmockUrl } from "./integration-file.js";
import { runTeardown, type TeardownStep } from "./teardown.js";
import { fileTemporal } from "./worker-temporal.js";

const execFileP = promisify(execFileCb);

const DEVBASE_IMAGE = "ghcr.io/iskhakovt/cogmo-devbase:test";
const SKILLS_IMAGE = "ghcr.io/iskhakovt/cogmo-skills:test";
const SKILLS_REPO = "skills";

/**
 * Read by `src/env.ts`, so set before anything imports it: the task image
 * `buildTaskImage` builds, register's skills image, and the root for the task
 * worktrees, which `beforeAll` creates, so a skipped suite leaves nothing.
 */
const hoisted = await vi.hoisted(async () => {
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const taskImage = `cogmo-skill-authoring-task:${process.pid}`;
  const worktreesDir = join(tmpdir(), `cogmo-skill-authoring-worktrees-${process.pid}`);
  // The boot's toolchain commit names VERSION in its subject, which the CLI's
  // prompt carries under `Recent commits:`; the cassette was recorded at `dev`.
  process.env.VERSION = "dev";
  process.env.COGMO_DEVBASE_IMAGE = taskImage;
  process.env.COGMO_SKILLS_IMAGE = "ghcr.io/iskhakovt/cogmo-skills:test";
  process.env.COGMO_WORKTREES_DIR = worktreesDir;
  return { taskImage, worktreesDir };
});

const IS_RECORD = process.env.RECORD === "1";
/**
 * The author cogmo commits as when the CLI leaves its changes uncommitted
 * (`commit-push.ts` composes it from the identity's `login` and `id`).
 */
const COMMIT_AUTHOR = { login: "test-user", id: "0" } as const;

const docker = new Docker();

/** The daemon, or why the suite can't run on it. */
async function probeDaemon(): Promise<ContainerHost | { skip: string }> {
  for (const image of [DEVBASE_IMAGE, SKILLS_IMAGE]) {
    if (!(await imagePresent(docker, image))) return { skip: `${image} not present` };
  }
  return resolveContainerHost(docker);
}

const daemon = await probeDaemon();

// --- Outbound capture (mirrors pipeline.integration.test.ts) ─────────

interface CapturedOutbound {
  platformAddress: string;
  content: string;
}
const capturedOutbound: CapturedOutbound[] = [];

/** Encoded in the session's platform address, so it is the same in every run. */
const TEST_RUN_ID = "skill-author";

describe.skipIf("skip" in daemon)("skill-authoring e2e", { timeout: 40 * 60_000 }, () => {
  let bootstrapResult: Awaited<ReturnType<typeof bootstrap>>;
  let db: ReturnType<typeof drizzle<typeof schema>>;
  let connection: Awaited<ReturnType<typeof connect>>;
  /** The file's Temporal worker, which runs `coding-auto-register-skill`. */
  let temporalWorker: { worker: TemporalWorker; running: Promise<void> } | undefined;
  let defaultUserId: string;
  let giteaContainer: StartedTestContainer | undefined;
  let gitea: StartedGitea | undefined;
  /** Where the test process and the task container both reach Gitea. */
  let giteaForward: Forwarder | undefined;
  let sandboxInstanceId: string | undefined;
  let taskImageBuilt = false;
  /** The bare skills repo `bootstrap()` registers and register reads. */
  let skillsPath: string;
  /** Recorded as each task row appears, so a timed-out run's volumes go too. */
  const taskIds = new Set<string>();
  /** The bodies of the `POST /pulls` calls the stub Octokit answered. */
  const pullsCreated: Array<z.infer<typeof PullsCreateSchema>> = [];

  beforeAll(async () => {
    if ("skip" in daemon) return;
    defaultUserId = fileDefaultUserId();
    db = drizzle({ connection: fileDatabaseUrl(), schema });
    // Named by pid, so clear what a crashed run with the same pid left.
    await rm(hoisted.worktreesDir, { recursive: true, force: true });
    await mkdir(hoisted.worktreesDir, { mode: 0o700 });

    await buildTaskImage(hoisted.taskImage, daemon.rootless);
    taskImageBuilt = true;

    giteaContainer = await startGiteaContainer();
    gitea = await initGitea(giteaContainer);
    await createGiteaRepo(gitea, { name: SKILLS_REPO, autoInit: false, defaultBranch: "main" });
    giteaForward = await forwardOnHostAddress(daemon.hostAddress, {
      host: gitea.container.getHost(),
      port: gitea.port,
    });
    const remoteUrl = `http://${daemon.hostAddress}:${giteaForward.port}/${GITEA_USER}/${SKILLS_REPO}.git`;
    await seedRemoteMain(remoteUrl, gitea.token);

    const store = new DrizzleSandboxStore();
    const runInTx = transactor(db);
    const instance = await runInTx((tx) =>
      store.insertInstance(tx, { host: "skill-authoring", pid: process.pid }),
    );
    sandboxInstanceId = instance.id;
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx,
      instanceId: instance.id,
      volumeNameLock: new InMemoryVolumeNameLock(),
      askpassBaseDir: expectDefined(process.env.SANDBOX_ASKPASS_DIR, "SANDBOX_ASKPASS_DIR"),
    });

    const signingKeypair = await generateSigningKeypair();

    // Init the bare skills repo + wire origin BEFORE `bootstrap()` so
    // `ensureSkillsCodingRepo` reads the right `origin` for the row.
    skillsPath = expectDefined(
      process.env.COGMO_SKILLS_PATH,
      "COGMO_SKILLS_PATH not set by integration setup",
    );
    await bootstrapSkillsRepo({ path: skillsPath });
    await setOriginAndFetch(skillsPath, remoteUrl, gitea.token);

    // llmock forwards a record run's misses with this key; replay never
    // reaches Anthropic.
    const anthropicKey = IS_RECORD ? expectDefined(process.env.ANTHROPIC_API_KEY) : "test-key";
    await seedSecretsAndProvider({
      db,
      anthropicApiKey: anthropicKey,
      llmockUrl: fileLlmockUrl(),
      identity: {
        pat: gitea.token,
        sshPrivateKey: signingKeypair.privateKey,
        sshPublicKey: signingKeypair.publicKey,
        ...COMMIT_AUTHOR,
      },
    });
    const provider = new AnthropicProvider(anthropicKey, fileLlmockUrl());

    // Auto-approve plans so the orchestrator drives plan -> execute
    // -> commit -> PR without a manual gate.
    await db
      .update(profiles)
      .set({ codingAutoapproveMode: "on" })
      .where(eq(profiles.userId, defaultUserId));

    bootstrapResult = await bootstrap({
      providerOverride: provider,
      sandboxClientOverride: { client: sandbox, instanceId: instance.id },
      // Both modes: the cassette covers the model, not the skill's own
      // request, so a live CoinGecko would make the run depend on its uptime
      // and rate limits in replay and record alike.
      skillCtxHttpOverride: makeStubSkillNetwork(),
      codingAuthOverride: async () =>
        // Pinned model + disabled thinking match `claude-cli.integration.test.ts`
        // and keep the recorded requests stable across runs.
        ok({
          ANTHROPIC_API_KEY: anthropicKey,
          ANTHROPIC_BASE_URL: llmockUrlForContainer(daemon.hostAddress),
          ANTHROPIC_MODEL: "claude-haiku-4-5-20251001",
          MAX_THINKING_TOKENS: "0",
        }),
      octokitFactory: makeStubOctokitFactory(pullsCreated, async (branch) =>
        expectDefined(
          await giteaBranchSha(expectDefined(gitea, "gitea"), SKILLS_REPO, branch),
          "the pushed branch",
        ),
      ),
    });

    const captureOutbound = bootstrapResult.inngest.createFunction(
      { id: "skill-authoring-capture-outbound", triggers: [directOutbound] },
      async ({ event }) => {
        capturedOutbound.push(event.data);
        return { captured: true };
      },
    );

    connection = await connect({
      apps: [
        {
          client: bootstrapResult.inngest,
          functions: [...bootstrapResult.functions, captureOutbound],
        },
      ],
    });
    // The worker `cogmo serve` runs, without its Schedule reconcile, which
    // would delete the Schedules of other files sharing the namespace.
    const { temporal, dispatcher, publisher } = bootstrapResult.orchestration;
    const worker = await createTemporalWorker({
      connection: temporal.connection,
      namespace: temporal.namespace,
      taskQueue: fileTemporal().taskQueue,
      dispatcher,
      publisher,
      activities: bootstrapResult.temporalActivities,
      workflowBundle: await productionWorkflowBundle(logger),
      shutdownGraceTime: "1s",
      logger,
      sinks: {},
    });
    temporalWorker = { worker, running: worker.run() };
  }, 10 * 60_000);

  afterAll(async () => {
    // Every step runs, in order, whatever an earlier one did; the failures
    // are reported together at the end.
    await runTeardown([
      // First, so no relay pass publishes to a closed endpoint or client.
      [
        "owed-event relay",
        async () => {
          if (bootstrapResult) await bootstrapResult.owedRelay.stop();
        },
      ],
      ["inngest connection", async () => connection?.close()],
      [
        "temporal worker",
        async () => {
          if (!temporalWorker) return;
          temporalWorker.worker.shutdown();
          await temporalWorker.running;
        },
      ],
      ...(bootstrapResult ? bootstrapTeardown(bootstrapResult) : []),
      ["task containers", () => removeTaskContainers(sandboxInstanceId)],
      [
        "task volumes",
        () =>
          runTeardown(
            [...taskIds].map((taskId): TeardownStep => {
              const volume = `cogmo-task-home-${taskId}`;
              return [
                `volume ${volume}`,
                () =>
                  removeIgnoringNotFound(() => docker.getVolume(volume).remove({ force: true })),
              ];
            }),
          ),
      ],
      [
        "task image",
        async () => {
          if (!taskImageBuilt) return;
          await removeIgnoringNotFound(() =>
            docker.getImage(hoisted.taskImage).remove({ force: true }),
          );
        },
      ],
      ["gitea forwarder", async () => giteaForward?.close()],
      ["gitea", async () => giteaContainer?.stop()],
      ["database", async () => db?.$client.end()],
      ["worktrees dir", () => rm(hoisted.worktreesDir, { recursive: true, force: true })],
    ]);
  });

  it("creates a skill via chat and invokes it on the next turn", async () => {
    if ("skip" in daemon) return;
    // --- Turn 1: ask for the skill ----------------------------------
    // Set auto-approve on ALL profiles right before the task runs —
    // bootstrap's profile-management might reset the default profile's
    // codingAutoapproveMode, so the earlier beforeAll update isn't load-
    // bearing. The orchestrator's resolver reads the conversation's
    // profile via JOIN, so the value at task-run time is what counts.
    //
    // TODO: drop this blanket UPDATE once bootstrap's profile-management
    // is made idempotent on `codingAutoapproveMode` (currently it may
    // overwrite the value on every boot). At single-row scale here the
    // unscoped update is harmless, but it's a smell worth fixing at the
    // source.
    await db.update(profiles).set({ codingAutoapproveMode: "on" });
    const { conversationId, sessionId } = await seedConversation(
      db,
      defaultUserId,
      bootstrapResult.profile.id,
    );
    await sendInbound(
      db,
      sessionId,
      conversationId,
      "Create a skill called btc-spot that fetches the current bitcoin USD price " +
        "from coingecko (https://api.coingecko.com/api/v3/simple/price?ids=bitcoin&vs_currencies=usd) " +
        "and returns { price: <number> }. Fetch it with `await ctx.http.get(url)`, which " +
        "returns a dict with 'status' and 'body' — parse the body with json.loads. Do NOT " +
        "use urllib or any third-party HTTP library, do NOT declare dependencies in " +
        "SKILL.md, do NOT create a requirements.lock file.",
    );
    await bootstrapResult.orchestration.publisher.send(
      buildInboundArrivedEvent({
        conversationId,
        inboundMessageId: await latestInboundId(db, conversationId),
      }),
    );

    // The CLI runs for real in both modes; a record run also waits on the model.
    const task = await waitForCodingTask(db, {
      conversationId,
      timeoutMs: IS_RECORD ? 20 * 60_000 : 10 * 60_000,
      seen: taskIds,
    });
    if (task.status !== "pr_open") {
      console.error(
        `[skill-authoring e2e] task ended in ${task.status} — failureReason="${task.failureReason}" failureDetail=${JSON.stringify(task.failureDetail)}`,
      );
    }
    expect(task.status).toBe("pr_open");
    // The dry run passed, after however many fix passes the recording took,
    // on the tip the container pushed to the remote and the PR names.
    expect(task.presubmitVerdict).toMatchObject({ kind: "passed" });
    const judged = expectDefined(task.presubmitVerdict?.sha, "the judged tip");
    expect(judged).toBe(task.prMetadata?.branchSha);
    const branch = expectDefined(task.worktreeAssignment?.branch, "the task branch");
    expect(await giteaBranchSha(expectDefined(gitea), SKILLS_REPO, branch)).toBe(judged);
    // The PR the task opened names that branch as its head.
    expect(pullsCreated).toHaveLength(1);
    expect(pullsCreated[0]?.head).toBe(branch);

    // Skill registered. It is stdlib-only, so `lockfileHash` is null;
    // `runner.container.integration.test.ts` covers a skill with a lockfile.
    const skillRow = await waitForSkill(db, "btc-spot", 60_000);
    expect(skillRow.name).toBe("btc-spot");

    // --- Turn 2: invoke the new skill -------------------------------
    // Names the skill: the turn tests that the new tool is offered and runs,
    // not which of it and `web_answer` the model prefers for a price.
    // Only a reply captured after turn two's request can answer it.
    const turnTwoFrom = capturedOutbound.length;
    await sendInbound(db, sessionId, conversationId, "What's bitcoin at? Use the btc-spot skill.");
    await bootstrapResult.orchestration.publisher.send(
      buildInboundArrivedEvent({
        conversationId,
        inboundMessageId: await latestInboundId(db, conversationId),
      }),
    );

    // Assert on the skill's own run, not on the reply text. The prose the
    // model writes is a weak proxy — it can produce a plausible number
    // from any source, which is how this test passed for months while the
    // skill itself was erroring and the agent quietly fell back to
    // `web_answer`. A completed run whose output carries a numeric price
    // is the thing the suite exists to prove.
    const run = await waitForSkillRun(db, skillRow.id, 60_000);
    expect(run.status).toBe("success");
    // Only the stand-in network answers with this exact figure, so a match
    // proves the skill's request never left the test process.
    const price = (run.output as { price?: unknown } | null)?.price;
    expect(price).toBe(STUB_BTC_USD);

    // And that figure reaches the user, as a number of its own: not part of
    // `$164,725`, `-$64,725` or `$64,725.99`. No turn-one reply carries it, so
    // the match is turn two's reply and not a late event from turn one.
    const figure = new RegExp(
      `(?<![\\d,.]|-\\$?)(?:${STUB_BTC_USD}|${STUB_BTC_USD.toLocaleString("en-US")})(?!\\d|,\\d|\\.\\d*[1-9])`,
    );
    await waitForOutbound((e) => e.platformAddress === sessionId && figure.test(e.content), {
      from: turnTwoFrom,
      timeoutMs: 60_000,
    });
  });
});

// --- Helpers ─────────────────────────────────────────────────────────

/**
 * The task image: `cogmo-devbase:test` run as the test process's uid in a
 * container, with its home chowned to it. Why: `design/testing.md` ->
 * Skill-Authoring Integration -> Task container.
 */
async function buildTaskImage(tag: string, rootless: boolean): Promise<void> {
  const user = rootless
    ? "0:0"
    : `${expectDefined(process.getuid?.(), "uid")}:${expectDefined(process.getgid?.(), "gid")}`;
  const dir = await mkdtemp(join(tmpdir(), "cogmo-skill-authoring-image-"));
  try {
    await writeFile(
      join(dir, "Dockerfile"),
      [
        `FROM ${DEVBASE_IMAGE}`,
        "USER 0:0",
        `RUN chown -R ${user} /home/vscode`,
        `USER ${user}`,
        "ENV HOME=/home/vscode IS_SANDBOX=1",
        "",
      ].join("\n"),
    );
    const stream = await docker.buildImage({ context: dir, src: ["Dockerfile"] }, { t: tag });
    const output = await new Promise<ReadonlyArray<{ error?: string }>>((resolve, reject) => {
      docker.modem.followProgress(stream, (err: Error | null, res: Array<{ error?: string }>) =>
        err ? reject(err) : resolve(res),
      );
    });
    const failed = output.find((line) => line.error !== undefined);
    if (failed) throw new Error(`building ${tag} failed: ${failed.error}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

interface Forwarder {
  readonly port: number;
  /** Destroys every relayed connection and resolves once the listener has closed. */
  close(): Promise<void>;
}

/**
 * A TCP forwarder from `hostAddress` to a port the daemon published. A daemon
 * may publish ports on loopback only, which a task container can't reach; the
 * test process can listen where llmock does.
 */
async function forwardOnHostAddress(
  hostAddress: string,
  published: { host: string; port: number },
): Promise<Forwarder> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const server = createServer((inbound) => {
    const outbound = tcpConnect(published.port, published.host);
    track(inbound);
    track(outbound);
    inbound.pipe(outbound).pipe(inbound);
    inbound.on("error", () => outbound.destroy());
    outbound.on("error", () => inbound.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, hostAddress, resolve);
  });
  return { port: portOf(server), close: () => closeForwarder(server, sockets) };
}

function closeForwarder(server: Server, sockets: Set<Socket>): Promise<void> {
  const closed = new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  for (const socket of sockets) socket.destroy();
  return closed;
}

function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("forwarder has no TCP port");
  return address.port;
}

/** Gives the empty Gitea repo a `main`: one empty commit, which the boot builds on. */
async function seedRemoteMain(remoteUrl: string, token: string): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cogmo-skills-seed-"));
  try {
    await execFileP("git", ["init", "--initial-branch=main", dir]);
    await execFileP("git", [
      "-C",
      dir,
      "-c",
      "user.email=skill-author-test@cogmo",
      "-c",
      "user.name=skill-author-test",
      "commit",
      "--allow-empty",
      "-m",
      "skill-authoring e2e: empty main",
    ]);
    await withGitAskpass(token, async (env) =>
      execFileP("git", ["-C", dir, "push", remoteUrl, "HEAD:refs/heads/main"], {
        env: { ...process.env, ...env },
      }),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * One teardown step per service the boot started after the workers, each
 * stopped on its own, in `shutdownServe`'s order.
 */
function bootstrapTeardown(booted: Awaited<ReturnType<typeof bootstrap>>): TeardownStep[] {
  const { sandbox } = booted;
  return [
    ["liveness", async () => booted.liveness.stop()],
    ...booted.adapters.map(
      ({ adapter }, i): TeardownStep => [`adapter ${i}`, async () => adapter.stop()],
    ),
    ["coding streams", async () => booted.codingStreams.close()],
    ["mcp registry", async () => booted.mcpRegistry.stop()],
    ["skill runner", async () => booted.skillRunner.shutdown()],
    ["sandbox", async () => sandbox?.shutdown()],
    ["temporal client", async () => booted.orchestration.temporal.close()],
  ];
}

/** Removes the task containers the sandbox instance left, each on its own. */
async function removeTaskContainers(sandboxInstanceId: string | undefined): Promise<void> {
  if (sandboxInstanceId === undefined) return;
  const leftover = await docker.listContainers({
    all: true,
    filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${sandboxInstanceId}`] },
  });
  await runTeardown(
    leftover.map(
      (c): TeardownStep => [
        `container ${c.Id}`,
        () => removeIgnoringNotFound(() => docker.getContainer(c.Id).remove({ force: true })),
      ],
    ),
  );
}

/** The one endpoint the stand-in network serves. */
const COINGECKO_PRICE_URL = "https://api.coingecko.com/api/v3/simple/price";
/**
 * BTC/USD as the stand-in network reports it — the figure in the recorded
 * turn-2 reply, so the skill's output and the replayed prose agree.
 */
const STUB_BTC_USD = 64725;

/**
 * Stand-in network for the authored skill's `ctx.http`: one host that
 * resolves to a public address and answers GET on one endpoint. Any other
 * host, path or method fails the way a missing host or an unreachable server
 * would, which surfaces in the skill run's `error` rather than as a silent
 * live request. The query is deliberately not matched — a re-recorded skill
 * may add harmless parameters, and one that asks for another coin fails on
 * the missing key anyway.
 */
function makeStubSkillNetwork(): NonNullable<BootstrapOptions["skillCtxHttpOverride"]> {
  return {
    resolveHost: async (hostname) => {
      if (hostname !== new URL(COINGECKO_PRICE_URL).hostname) {
        throw new Error(`stand-in network has no DNS entry for ${hostname}`);
      }
      return [{ address: "104.18.32.7", family: 4 }];
    },
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      // As in `fetch` itself, `init.method` wins over the Request's own.
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method !== "GET" || `${url.origin}${url.pathname}` !== COINGECKO_PRICE_URL) {
        throw new Error(`stand-in network has no route for ${method} ${url.origin}${url.pathname}`);
      }
      return new Response(JSON.stringify({ bitcoin: { usd: STUB_BTC_USD } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  };
}

/** The part of a `POST /pulls` body the suite asserts on. */
const PullsCreateSchema = z.object({ head: z.string(), base: z.string() });

/**
 * Real Octokit + stub fetch — answers the GitHub calls the task makes, in both
 * modes, as GitHub would: the open-PR lookup lists the PRs created so far, the
 * create records its body in `pullsCreated`, and the read returns the PR. The
 * PR's head branch is already on the Gitea remote, where the task container
 * pushed it, so its head sha is the branch's there (`branchSha`).
 */
function makeStubOctokitFactory(
  pullsCreated: Array<z.infer<typeof PullsCreateSchema>>,
  branchSha: (branch: string) => Promise<string>,
): (pat: string) => Octokit {
  const prs: Array<{ number: number; owner: string; repo: string; head: string; base: string }> =
    [];
  const view = async (pr: (typeof prs)[number]) => ({
    number: pr.number,
    html_url: `https://github.example/${pr.owner}/${pr.repo}/pull/${pr.number}`,
    created_at: "2026-12-21T10:00:00Z",
    head: {
      ref: pr.head,
      sha: await branchSha(pr.head),
      repo: { full_name: `${pr.owner}/${pr.repo}` },
    },
    base: { ref: pr.base },
  });
  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const stubFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = init?.method ?? "GET";
    const pullsMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls$/);
    const pullMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)$/);
    if (method === "GET" && pullsMatch) {
      const [, owner, repo] = pullsMatch;
      const listed = prs.filter(
        (pr) =>
          pr.owner === owner &&
          pr.repo === repo &&
          `${owner}:${pr.head}` === url.searchParams.get("head") &&
          pr.base === url.searchParams.get("base"),
      );
      return json(await Promise.all(listed.map(view)), 200);
    }
    if (method === "POST" && pullsMatch) {
      const [, owner, repo] = pullsMatch;
      const body = PullsCreateSchema.parse(
        JSON.parse(typeof init?.body === "string" ? init.body : "{}"),
      );
      pullsCreated.push(body);
      const pr = {
        number: prs.length + 1,
        owner: expectDefined(owner, "owner"),
        repo: expectDefined(repo, "repo"),
        head: body.head,
        base: body.base,
      };
      prs.push(pr);
      return json(await view(pr), 201);
    }
    if (method === "GET" && pullMatch) {
      const [, owner, repo, number] = pullMatch;
      const pr = prs.find(
        (candidate) =>
          candidate.owner === owner &&
          candidate.repo === repo &&
          candidate.number === Number(number),
      );
      if (pr !== undefined) return json(await view(pr), 200);
    }
    // Fail loud: a 503 here would surface as a generic Octokit retry
    // exhaustion several layers from the missing handler. Throwing
    // puts the unsupported call directly in the test stack trace.
    // Extend this stub (above) when adding new GitHub touchpoints.
    throw new Error(`stub octokit: unsupported ${method} ${url.href}`);
  };
  return (pat: string) => new Octokit({ auth: pat, request: { fetch: stubFetch } });
}

/**
 * Generate an Ed25519 keypair in OpenSSH format via `ssh-keygen`.
 * Node's `generateKeyPairSync` only emits PKCS#8 PEM, which the
 * `ssh-keygen -Y sign` signer git invokes under `gpg.format=ssh`
 * rejects. Commits go out "Unverified" — fine for test runs because
 * push / PR-open don't gate on signature verification.
 */
async function generateSigningKeypair(): Promise<{ privateKey: string; publicKey: string }> {
  const dir = await mkdtemp(join(tmpdir(), "cogmo-signing-key-"));
  try {
    const keyPath = join(dir, "key");
    await execFileP("ssh-keygen", [
      "-t",
      "ed25519",
      "-f",
      keyPath,
      "-N",
      "",
      "-C",
      "cogmo-test-signing",
      "-q",
    ]);
    const [privateKey, publicKey] = await Promise.all([
      readFile(keyPath, "utf8"),
      readFile(`${keyPath}.pub`, "utf8"),
    ]);
    return { privateKey, publicKey };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function setOriginAndFetch(
  skillsPath: string,
  remoteUrl: string,
  token: string,
): Promise<void> {
  // Origin URL is stored without credentials — auth flows through the
  // askpass helper, matching how the orchestrator's own git ops work.
  await execFileP("git", ["-C", skillsPath, "remote", "add", "origin", remoteUrl]).catch(async () =>
    execFileP("git", ["-C", skillsPath, "remote", "set-url", "origin", remoteUrl]),
  );
  // Bare repo: fetch main into refs/heads/main directly so worktrees
  // can branch from it.
  await withGitAskpass(token, async (env) => {
    await execFileP(
      "git",
      ["-C", skillsPath, "fetch", "origin", "+refs/heads/main:refs/heads/main"],
      { env: { ...process.env, ...env } },
    );
  });
}

async function seedSecretsAndProvider(opts: {
  db: ReturnType<typeof drizzle<typeof schema>>;
  anthropicApiKey: string;
  llmockUrl: string;
  identity: {
    pat: string;
    sshPrivateKey: string;
    sshPublicKey: string;
    login: string;
    id: string;
  };
}): Promise<void> {
  const masterKeyRaw = expectDefined(process.env.COGMO_MASTER_KEY, "COGMO_MASTER_KEY not set");
  const encKey = deriveMasterKey(parseMasterKey(masterKeyRaw), "cogmo/secrets-at-rest/v1");

  const identityEnc = encrypt(encKey, JSON.stringify(opts.identity));
  const anthropicEnc = encrypt(encKey, opts.anthropicApiKey);

  await opts.db.transaction(async (tx) => {
    // `github_identity:default` — `coding_repos.identity_name`
    // resolves to "default" via `ensureSkillsCodingRepo`.
    await tx
      .insert(secrets)
      .values({
        name: "github_identity:default",
        ciphertext: toBase64(identityEnc.ciphertext),
        nonce: toBase64(identityEnc.nonce),
        description: "skill-authoring e2e test",
      })
      .onConflictDoUpdate({
        target: secrets.name,
        set: {
          ciphertext: toBase64(identityEnc.ciphertext),
          nonce: toBase64(identityEnc.nonce),
        },
      });

    // `anthropic_api_key` — not load-bearing for the agent loop here
    // (`providerOverride` short-circuits the resolver) but seeded so
    // any indirect secrets lookup succeeds during bootstrap.
    const [anthropicSecret] = await tx
      .insert(secrets)
      .values({
        name: "anthropic_api_key",
        ciphertext: toBase64(anthropicEnc.ciphertext),
        nonce: toBase64(anthropicEnc.nonce),
        description: "skill-authoring e2e test",
      })
      .onConflictDoUpdate({
        target: secrets.name,
        set: {
          ciphertext: toBase64(anthropicEnc.ciphertext),
          nonce: toBase64(anthropicEnc.nonce),
        },
      })
      .returning({ id: secrets.id });
    if (!anthropicSecret) throw new Error("anthropic_api_key secret insert returned no row");

    // `llm_providers` row + a `model_providers` mapping for the
    // default profile's model.
    const [provider] = await tx
      .insert(llmProviders)
      .values({
        name: "anthropic",
        type: "anthropic",
        baseUrl: opts.llmockUrl,
        secretId: anthropicSecret.id,
        attrs: {},
      })
      .onConflictDoUpdate({
        target: llmProviders.name,
        set: { baseUrl: opts.llmockUrl, secretId: anthropicSecret.id },
      })
      .returning({ id: llmProviders.id });
    if (!provider) throw new Error("llm_providers insert returned no row");

    // Route the cassette's model, so the host agent loop replays against
    // the recorded fixtures.
    await pinOrgProfileToCassetteModel(tx);
    await tx
      .insert(modelProviders)
      .values({
        model: CASSETTE_CHAT_MODEL,
        providerId: provider.id,
        position: 0,
        userSelectable: true,
      })
      .onConflictDoNothing();
  });
}

/**
 * `profileId` is the org profile `bootstrap()` resolves as the default, not an
 * unordered pick of a `profiles` row.
 */
async function seedConversation(
  db: ReturnType<typeof drizzle<typeof schema>>,
  userId: string,
  profileId: string,
): Promise<{ conversationId: string; sessionId: string }> {
  const channelRows = await db.select({ id: channels.id }).from(channels).limit(1);
  const channelId = expectDefined(channelRows[0]?.id);
  const [conv] = await db
    .insert(conversations)
    .values({ userId, profileId, isPrivate: true })
    .returning({ id: conversations.id });
  const conversationId = expectDefined(conv?.id);
  const [session] = await db
    .insert(channelSessions)
    .values({
      channelId,
      // Encodes TEST_RUN_ID rather than Date.now(), so the platform
      // address is the same in every run.
      platformAddress: `skill-${TEST_RUN_ID}`,
      conversationId,
      status: "active",
      receive: "routed",
    })
    .returning({ id: channelSessions.id, platformAddress: channelSessions.platformAddress });
  const sessionId = expectDefined(session?.id);
  return { conversationId, sessionId: session?.platformAddress ?? sessionId };
}

async function sendInbound(
  db: ReturnType<typeof drizzle<typeof schema>>,
  sessionPlatformAddress: string,
  conversationId: string,
  content: string,
): Promise<void> {
  const sessionRows = await db
    .select({ id: channelSessions.id })
    .from(channelSessions)
    .where(eq(channelSessions.platformAddress, sessionPlatformAddress))
    .limit(1);
  const sessionId = expectDefined(sessionRows[0]?.id);
  await db.insert(inboundMessages).values({
    channelSessionId: sessionId,
    conversationId,
    content,
    platformTs: new Date(),
    source: "user",
    batchStatus: "pending",
  });
}

async function latestInboundId(
  db: ReturnType<typeof drizzle<typeof schema>>,
  conversationId: string,
): Promise<string> {
  const rows = await db
    .select({ id: inboundMessages.id, createdAt: inboundMessages.createdAt })
    .from(inboundMessages)
    .where(eq(inboundMessages.conversationId, conversationId));
  const sorted = rows.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return expectDefined(sorted[0]?.id);
}

/** Waits for the conversation's task to end, adding each task id it sees to `seen`. */
async function waitForCodingTask(
  db: ReturnType<typeof drizzle<typeof schema>>,
  opts: { conversationId: string; timeoutMs: number; seen: Set<string> },
): Promise<typeof codingTasks.$inferSelect> {
  const start = Date.now();
  let lastSeenStatus = "";
  return vi.waitFor(
    async () => {
      const all = await db
        .select()
        .from(codingTasks)
        .where(eq(codingTasks.conversationId, opts.conversationId))
        .orderBy(desc(codingTasks.createdAt));
      for (const row of all) opts.seen.add(row.id);
      const rows = all.filter((r) => r.status !== "queued");
      const latest = rows[0];
      if (latest && latest.status !== lastSeenStatus) {
        lastSeenStatus = latest.status;
        console.error(
          `[skill-authoring e2e] task status: ${latest.status} (${Math.round((Date.now() - start) / 1000)}s)`,
        );
      }
      const terminal = rows.find(
        (r) => r.status === "pr_open" || r.status === "failed" || r.status === "cancelled",
      );
      if (!terminal) {
        throw new Error(`coding task not terminal yet; last status: ${lastSeenStatus}`);
      }
      return terminal;
    },
    { timeout: opts.timeoutMs, interval: 1000 },
  );
}

async function waitForSkill(
  db: ReturnType<typeof drizzle<typeof schema>>,
  name: string,
  timeoutMs: number,
): Promise<typeof skills.$inferSelect> {
  return vi.waitFor(
    async () => {
      const rows = await db.select().from(skills).where(eq(skills.name, name)).limit(1);
      const row = rows[0];
      if (!row) throw new Error(`skill '${name}' not yet registered`);
      return row;
    },
    { timeout: timeoutMs, interval: 500 },
  );
}

/** Newest run for the skill, once it has left `running`. */
async function waitForSkillRun(
  db: ReturnType<typeof drizzle<typeof schema>>,
  skillId: string,
  timeoutMs: number,
): Promise<typeof skillRuns.$inferSelect> {
  return vi.waitFor(
    async () => {
      const rows = await db
        .select()
        .from(skillRuns)
        .where(and(eq(skillRuns.skillId, skillId), ne(skillRuns.status, "running")))
        .orderBy(desc(skillRuns.createdAt))
        .limit(1);
      const row = rows[0];
      if (!row) throw new Error(`no finished skill_runs row for skill ${skillId}`);
      return row;
    },
    { timeout: timeoutMs, interval: 500 },
  );
}

/** The first captured outbound at index `from` or later that `predicate` accepts. */
async function waitForOutbound(
  predicate: (e: CapturedOutbound) => boolean,
  opts: { from: number; timeoutMs: number },
): Promise<CapturedOutbound> {
  return vi.waitFor(
    () => {
      const match = capturedOutbound.slice(opts.from).find(predicate);
      if (!match) throw new Error("no matching directOutbound event yet");
      return match;
    },
    { timeout: opts.timeoutMs, interval: 200 },
  );
}
