#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { command, flag, subcommands } from "cmd-ts";
import { choice, optionalOption } from "./cli/args.js";
import type { MigrationCliDeps } from "./cli/memory-migrations.js";
import type { MigrateSkillsRemoteCliDeps } from "./cli/migrate-skills-remote.js";
import type { ModelCliDeps } from "./cli/model.js";
import type { ObserverCliDeps } from "./cli/observer.js";
import { CONSOLE_IO, type CommandTree, loadCommandGroups, runCli } from "./cli/run.js";
import type { SchedulesCliDeps } from "./cli/schedules.js";
import type { SecretsCliDeps } from "./cli/secrets.js";
import type { EgressCheckCliDeps, SkillsCliDeps } from "./cli/skills.js";
import type { TemporalCliDeps } from "./cli/temporal.js";
import type { TurnControlCliDeps } from "./cli/turn.js";
import { sendLogsTo } from "./logger.js";
import { RESET_SCOPES, type ResetScope } from "./setup/reset-scopes.js";

/**
 * How long the exit waits for queued output. A reader that reads at all takes
 * megabytes within it; one that stopped would otherwise hold the process, and
 * `serve` past its bounded shutdown, open indefinitely.
 */
const FLUSH_BOUND_MS = 1_000;

// Each imports what it runs inside its handler, so `gen-key` and `web-token`
// work without a configured runtime.
const BUILT_INS = {
  serve: command({
    name: "serve",
    description: "Run the agent: Temporal worker, channel adapters and web UI.",
    args: {},
    handler: serve,
  }),
  seed: command({
    name: "seed",
    description: "Apply migrations and seed the default user, profile and channels.",
    args: {},
    handler: seedDefaults,
  }),
  setup: command({
    name: "setup",
    description: "Configure secrets, providers and channels.",
    args: {
      reset: optionalOption({
        long: "reset",
        type: choice(RESET_SCOPES, "scope"),
        description: `Clear stored state first: ${RESET_SCOPES.join(", ")}.`,
      }),
      nonInteractive: flag({
        long: "non-interactive",
        description: "Read the configuration from the environment instead of prompting.",
      }),
    },
    handler: setup,
  }),
  "gen-key": command({
    name: "gen-key",
    description: "Print a new COGMO_MASTER_KEY.",
    args: {},
    handler: genKey,
  }),
  "web-token": command({
    name: "web-token",
    description: "Print the web UI login token derived from COGMO_MASTER_KEY.",
    args: {},
    handler: webToken,
  }),
};

/** Command groups whose modules import the domain layer, imported on demand. */
const GROUPS: Record<string, () => Promise<CommandTree>> = {
  provider: async () => (await import("./cli/provider.js")).providerCli(CONSOLE_IO, loadCore),
  model: async () => (await import("./cli/model.js")).modelCli(CONSOLE_IO, loadModelDeps),
  subagent: async () => (await import("./cli/subagent.js")).subAgentCli(CONSOLE_IO, loadCore),
  profile: async () => (await import("./cli/profile.js")).profileCli(CONSOLE_IO, loadCore),
  mcp: async () => (await import("./cli/mcp.js")).mcpCli(CONSOLE_IO, loadCore),
  connector: async () => (await import("./cli/connector.js")).connectorCli(CONSOLE_IO, loadCore),
  "direct-client": async () =>
    (await import("./cli/direct-client.js")).directClientCli(CONSOLE_IO, loadCore),
  "image-provider": async () =>
    (await import("./cli/image-provider.js")).imageProviderCli(CONSOLE_IO, loadCore),
  "image-model": async () =>
    (await import("./cli/image-model.js")).imageModelCli(CONSOLE_IO, loadCore),
  skills: async () =>
    (await import("./cli/skills.js")).skillsCli(CONSOLE_IO, loadSkillsDeps, loadEgressCheckDeps),
  secrets: async () => (await import("./cli/secrets.js")).secretsCli(CONSOLE_IO, loadSecretsDeps),
  coding: async () => (await import("./cli/coding.js")).codingCli(CONSOLE_IO, loadCore),
  observer: async () =>
    (await import("./cli/observer.js")).observerCli(CONSOLE_IO, loadObserverDeps),
  events: async () => (await import("./cli/events.js")).eventsCli(CONSOLE_IO, loadCore),
  turn: async () =>
    (await import("./cli/turn.js")).turnCli(CONSOLE_IO, loadCore, loadTurnControlDeps),
  pipeline: async () => (await import("./cli/pipeline.js")).pipelineCli(CONSOLE_IO, loadCore),
  schedules: async () =>
    (await import("./cli/schedules.js")).schedulesCli(CONSOLE_IO, loadSchedulesDeps),
  temporal: async () =>
    (await import("./cli/temporal.js")).temporalCli(CONSOLE_IO, loadRebuildDeps),
  "migrate-memories": async () =>
    (await import("./cli/memory-migrations.js")).migrateMemoriesCli(loadMigrationDeps),
  backfill: async () => (await import("./cli/memory-migrations.js")).backfillCli(loadMigrationDeps),
  "migrate-skills-remote": async () =>
    (await import("./cli/migrate-skills-remote.js")).migrateSkillsRemoteCli(loadSkillsRemoteDeps),
};

const argv = process.argv.length > 2 ? process.argv.slice(2) : ["serve"];
// `serve`'s stdout is where its container runtime or systemd collects logs;
// every other command keeps stdout for output a caller may pipe.
sendLogsTo(argv[0] === "serve" ? "stdout" : "stderr");
const running = dispatch(argv);
// `process.exit` drops output still queued for a pipe, so give the OS a bounded
// wait to take it: a reader that stops reading can't hold the process open.
const drain = () =>
  Promise.race([
    Promise.all([flushed(process.stdout), flushed(process.stderr)]),
    setTimeout(FLUSH_BOUND_MS),
  ]);
await running.then(drain, drain);
// A command that threw rethrows here, after the drain, for Node's fatal-error handling.
process.exit(await running);

async function dispatch(argv: readonly string[]): Promise<number> {
  const cogmo = subcommands({
    name: "cogmo",
    description: "Personal agent runtime. With no command, runs `serve`.",
    cmds: await loadCommandGroups(argv, BUILT_INS, GROUPS),
  });
  return runCli(cogmo, argv, CONSOLE_IO);
}

/**
 * Settles once everything written to `stream` so far has left the process,
 * or the stream has failed: a reader that closed the pipe (`EPIPE`) gets no
 * more output, and the command still exits with its own code.
 */
function flushed(stream: NodeJS.WriteStream): Promise<void> {
  return new Promise((resolve) => {
    stream.on("error", () => resolve());
    stream.write("", () => resolve());
  });
}

/**
 * Data layer only: no sandbox client, no instance row, no reaper — an admin
 * command is harmless alongside `cogmo serve`.
 */
async function loadCore() {
  const { bootstrapCore } = await import("./index.js");
  return bootstrapCore();
}

async function loadSecretsDeps(): Promise<SecretsCliDeps> {
  const { readSecretValue } = await import("./cli/secret-input.js");
  const { runInTx, secretsStore, mcpStore } = await loadCore();
  return {
    runInTx,
    secretsStore,
    mcpStore,
    readValue: () => readSecretValue(process.stdin),
  };
}

async function loadSchedulesDeps(): Promise<SchedulesCliDeps> {
  const { sessionTiming } = await import("./boot/transport.js");
  const { runInTx, agentStore, transportStore, owedEventStore } = await loadCore();
  return {
    runInTx,
    agentStore,
    transportStore,
    owedEvents: owedEventStore,
    // Tabs stream from the serve process, which this command can't ask.
    isTabOpen: () => false,
    idleTimeoutMs: sessionTiming().idleTimeoutMs,
    clock: () => new Date(),
  };
}

/**
 * What `turn resume` and `turn abandon` reach the turn's workflow through.
 * Loading connects to nothing: `withTurnControl` opens a connection per call,
 * so a command that finds nothing to send never connects.
 */
async function loadTurnControlDeps(): Promise<TurnControlCliDeps> {
  const { withTemporalClient } = await import("./boot/temporal.js");
  const { PHASE_RETRIES, systemTimer, temporalTurnControl } = await import(
    "./agent/turn/send-turn-control.js"
  );
  return {
    withTurnControl: (use) =>
      withTemporalClient((temporal) => use(temporalTurnControl(temporal.client.workflow))),
    phaseRetry: { ...PHASE_RETRIES, wait: (ms) => setTimeout(ms) },
    timer: systemTimer(),
  };
}

async function loadRebuildDeps(): Promise<TemporalCliDeps> {
  // Ahead of every import that opens the pool: `DATABASE_URL` may carry `serve`'s name.
  const { nameConnections, REBUILD_CONNECTIONS } = await import("./db/connection-name.js");
  nameConnections(REBUILD_CONNECTIONS);
  const { hasHandover } = await import("./agent/cutover/has-handover.js");
  const { db } = await import("./db/index.js");
  return {
    // Ahead of `loadCore`, which migrates: a database never handed over stays
    // as its release left it.
    hasHandover: () => hasHandover(db),
    loadRebuild: async () => {
      const { countHandoverWork } = await import("./agent/cutover/count-handover-work.js");
      const { withRebuildNamespace } = await import("./boot/temporal.js");
      const { sessionTiming } = await import("./boot/transport.js");
      const { countServeConnections } = await import("./db/connection-name.js");
      const { bootstrapLock, runInTx, agentStore, pipelineRunStore, codingStore, skillDraftStore } =
        await loadCore();
      const { idleTimeoutMs } = sessionTiming();
      const work = {
        agentStore,
        runStore: pipelineRunStore,
        codingStore,
        draftStore: skillDraftStore,
        idleTimeoutMs,
      };
      return {
        bootstrapLock,
        runInTx,
        store: agentStore,
        withNamespace: withRebuildNamespace,
        countServeConnections: () => countServeConnections(db),
        countWork: (tx, handover) => countHandoverWork(tx, work, handover),
      };
    },
  };
}

async function loadModelDeps(): Promise<ModelCliDeps> {
  const { env } = await import("./env.js");
  const { runInTx, agentStore, modelCatalogStore } = await loadCore();
  return {
    runInTx,
    agentStore,
    loadLiveCatalog: async () => {
      const { loadModelCatalog } = await import("./agent/model-catalog/load-model-catalog.js");
      const { installLiveCatalog } = await import("./llm/litellm-data.js");
      await loadModelCatalog({
        runInTx,
        modelCatalogStore,
        installCatalog: installLiveCatalog,
        catalogUrl: env.MODEL_CATALOG_URL,
      });
    },
    // The only `model` command that publishes, so Temporal loads here.
    requestCatalogRefresh:
      env.MODEL_CATALOG_URL === "off"
        ? null
        : async () => {
            const { withPublisher } = await import("./boot/temporal.js");
            const { temporalFunctions } = await import("./boot/runtime.js");
            const { buildModelCatalogRefreshRequested } = await import("./temporal/events.js");
            const event = buildModelCatalogRefreshRequested(randomUUID());
            await withPublisher({ runInTx, store: agentStore }, temporalFunctions(), (publisher) =>
              publisher.send(event),
            );
          },
  };
}

/** The database as it is: `loadCore` would migrate it, and the listing changes nothing. */
async function loadObserverDeps(): Promise<ObserverCliDeps> {
  const { db, transactor } = await import("./db/index.js");
  const { DrizzleAgentStore } = await import("./agent/store/index.js");
  const runInTx = transactor(db);
  const store = new DrizzleAgentStore();
  return {
    runInTx,
    store,
    clock: () => new Date(),
    requestId: randomUUID(),
    // `--send` alone publishes, so Temporal loads here.
    publish: async (events) => {
      const { withPublisher } = await import("./boot/temporal.js");
      const { temporalFunctions } = await import("./boot/runtime.js");
      await withPublisher({ runInTx, store }, temporalFunctions(), (publisher) =>
        publisher.send(events),
      );
    },
  };
}

async function loadSkillsDeps(): Promise<SkillsCliDeps> {
  const { resolveSkillRunAs } = await import("./skills/run-as.js");
  const { rotateEgressCa } = await import("./skills/egress/rotate-egress-ca.js");
  const { egressCaDeps } = await import("./boot/egress.js");
  const { bootstrapCliSandbox, bootstrapCore, bootstrapSkillRunner } = await import("./index.js");
  const { createSandboxBackend } = await import("./sandbox/factory.js");
  const { env } = await import("./env.js");
  const core = await bootstrapCore();
  // Register's and approve's sessions run in the CLI's own client; container
  // skill execution stays off it and throws at call time, while wasm skills
  // and every admin subcommand run.
  const cliSandbox = await bootstrapCliSandbox(core, {
    config: env,
    createBackend: createSandboxBackend,
    signals: process,
  });
  // A CLI process leaves wasm children alone: they may be the serve's.
  const { skillRunner } = await bootstrapSkillRunner(
    core,
    { invoke: null, register: cliSandbox.sandbox },
    { reapWasmChildren: false },
  );
  return {
    runner: skillRunner,
    ownerRunAs: () => resolveSkillRunAs(core, { userId: core.user.id, profileId: core.profile.id }),
    rotateEgressCa: () => rotateEgressCa(egressCaDeps(core)),
    close: cliSandbox.close,
  };
}

/**
 * The database and the skills repo as they are: `bootstrapCore` would migrate
 * the one and initialise the other, and this command writes nothing.
 */
async function loadEgressCheckDeps(): Promise<EgressCheckCliDeps> {
  const { db, transactor } = await import("./db/index.js");
  const { env } = await import("./env.js");
  const { checkSkillsEgress } = await import("./skills/egress/check-skills-egress.js");
  const { DrizzleSkillStore } = await import("./skills/store/index.js");
  const runInTx = transactor(db);
  const store = new DrizzleSkillStore();
  const repoPath = env.COGMO_SKILLS_PATH;
  return { checkEgress: () => checkSkillsEgress({ runInTx, store, repoPath }) };
}

async function loadMigrationDeps(): Promise<MigrationCliDeps> {
  const { verifyHindsight } = await import("./index.js");
  const { independentProbeContext } = await import("./boot/checks.js");
  const { env } = await import("./env.js");
  const core = await loadCore();
  const { agentStore, runInTx } = core;
  return {
    hindsightUrl: env.HINDSIGHT_URL,
    hindsightApiKey: env.HINDSIGHT_API_KEY,
    agentStore,
    runInTx,
    resolveDefaultBankId: async () => {
      const user = await runInTx((tx) => agentStore.getFirstUser(tx));
      return user ? user.id : null;
    },
    verifyHindsight: () => verifyHindsight(core, independentProbeContext()),
  };
}

async function loadSkillsRemoteDeps(): Promise<MigrateSkillsRemoteCliDeps> {
  const { env } = await import("./env.js");
  // The orchestrator re-reads `coding_repos` per delegation, so a running
  // `cogmo serve` picks up a new `remote_url` on its next task.
  const { runInTx, codingStore, skillStore, secretsStore, bootstrapLock } = await loadCore();
  const { findSkillsRuntimeDir, loadReleaseToolchain } = await import("./skills/toolchain.js");
  return {
    runInTx,
    codingStore,
    skillStore,
    secretsStore,
    bootstrapLock,
    toolchain: await loadReleaseToolchain(findSkillsRuntimeDir(import.meta.url), env.VERSION),
    skillsRepoPath: env.COGMO_SKILLS_PATH,
  };
}

async function seedDefaults(): Promise<number> {
  const { seed } = await import("./seed.js");
  await seed();
  return 0;
}

async function setup(args: {
  reset: ResetScope | undefined;
  nonInteractive: boolean;
}): Promise<number> {
  const { runSetup } = await import("./setup/index.js");
  return runSetup({
    ...(args.reset && { reset: args.reset }),
    ...(args.nonInteractive && { nonInteractive: true }),
  });
}

async function genKey(): Promise<number> {
  const { generateMasterKey } = await import("./secrets/encryption.js");
  const key = generateMasterKey();
  console.log(`COGMO_MASTER_KEY=${key}`);
  console.log(
    "# Add this to your docker-compose.yml environment block,\n" +
      "# or write to a Docker secret and set COGMO_MASTER_KEY_FILE.\n" +
      "# This key encrypts all credentials in the database.\n" +
      "# Store it securely — losing it means re-entering all credentials.",
  );
  return 0;
}

async function webToken(): Promise<number> {
  // Read the master key directly (with the `_FILE` convention) rather than
  // the full env — like `gen-key`, this prints standalone without a
  // configured runtime (no DB / Temporal / Hindsight URLs needed).
  const { resolveEnvFile } = await import("./secrets/env-file.js");
  const masterKey = resolveEnvFile(process.env, "COGMO_MASTER_KEY");
  if (!masterKey) {
    console.error("COGMO_MASTER_KEY is required. Generate one with: cogmo gen-key");
    return 1;
  }
  const { deriveWebLoginToken } = await import("./web/auth/login-token.js");
  console.log(deriveWebLoginToken(masterKey));
  console.log(
    "# Paste this token into the web UI login to mint a session cookie.\n" +
      "# Derived from COGMO_MASTER_KEY — stored nowhere, safe to reprint.\n" +
      "# Rotate by bumping the purpose version in src/web/auth/login-token.ts.",
  );
  return 0;
}

async function serve(): Promise<number> {
  // Ahead of every import that opens the pool.
  const { nameConnections, SERVE_CONNECTIONS } = await import("./db/connection-name.js");
  nameConnections(SERVE_CONNECTIONS);
  const { bootstrap } = await import("./index.js");
  const { startWebUi } = await import("./boot/web.js");
  const { startConnectors } = await import("./boot/connector.js");
  const { startTemporalWorker } = await import("./boot/temporal.js");
  const { listenForSignals, runServe } = await import("./boot/serve.js");
  const { logger } = await import("./logger.js");
  const { SERVE_SHUTDOWN_BOUNDS, logShutdownOutcomes, serveResources, shutdownServe } =
    await import("./boot/shutdown.js");

  const boot = await bootstrap();
  await runServe<typeof boot>(boot, {
    listenForShutdown: () => listenForSignals(process),
    startWorker: (b) =>
      startTemporalWorker(
        b.orchestration,
        b.temporalActivities,
        SERVE_SHUTDOWN_BOUNDS.temporalGraceMs,
      ),
    startWebUi,
    startConnectors,
    teardown: async (b, started) =>
      logShutdownOutcomes(await shutdownServe(serveResources(b, started), SERVE_SHUTDOWN_BOUNDS)),
  });

  // Zero even when a step failed: the process did stop, and its log says what didn't.
  logger.info("cogmo stopped");
  return 0;
}
