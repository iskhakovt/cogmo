/**
 * Stage 2: the sandbox client, its instance row, and the background passes
 * boot starts on it; and the client `cogmo skills` builds without them.
 */

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import Docker from "dockerode";
import { err, Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { DAYTONA_API_KEY_SECRET } from "../sandbox/daytona/auth.js";
import { DAYTONA_CAPABILITIES } from "../sandbox/daytona/client.js";
import { createSandboxBackend, type SandboxBackendOptions } from "../sandbox/factory.js";
import {
  CogmoSocketProxy,
  type SandboxCapabilities,
  type SandboxClient,
  type SessionSandbox,
} from "../sandbox/index.js";
import { fetchRootless } from "../sandbox/proxy/daemon-lookups.js";
import { rootlessFromInfo, type SandboxRuntime } from "../sandbox/runtime.js";
import { storeChildContainers } from "../sandbox/store-child-containers.js";
import { storeContainerRows } from "../sandbox/store-container-rows.js";
import { storeTaskNetworks } from "../sandbox/store-task-networks.js";
import { storeTaskVolumes } from "../sandbox/store-task-volumes.js";
import { LOCAL_DOCKER_CAPABILITIES } from "../sandbox/supervisor.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import { DEFAULT_RESOURCE_LIMITS as SKILLS_DEFAULT_RESOURCE_LIMITS } from "../skills/worker-sysbox/host.js";
import { abortable } from "../util/abortable.js";
import { describeError } from "../util/describe-error.js";
import {
  BOOT_PROBE_DEADLINE_MS,
  BootCheckError,
  type BootClock,
  checkDirWritable,
  systemBootClock,
} from "./checks.js";
import { DEFAULT_CODING_RESOURCE_LIMITS } from "./limits.js";
import { scheduleSandboxImageWarm } from "./sandbox-image-warm.js";
import { type BootstrapOptions, type CoreDeps, NO_SANDBOX, type SandboxDeps } from "./stages.js";

/** The backend configuration stage 2 selects from: `env`'s. */
type SandboxConfig = Pick<
  typeof env,
  | "SANDBOX_BACKEND"
  | "SANDBOX_RUNTIME"
  | "SANDBOX_ALLOW_ROOTFUL_DAEMON"
  | "DAYTONA_API_URL"
  | "DAYTONA_ORGANIZATION_ID"
>;

/** A Local-Docker backend's configuration. */
interface LocalDockerChoice {
  backend: "local-docker";
  runtime: SandboxRuntime;
  /** `SANDBOX_ALLOW_ROOTFUL_DAEMON`: start on a daemon running as root, with a warning. */
  allowRootfulDaemon: boolean;
}

/** The backend stage 2's selection picks, or why it picks none. */
type SandboxBackendChoice =
  | { backend: "none"; reason: "runtime_unset" | "daytona_key_absent" }
  | LocalDockerChoice
  | { backend: "daytona"; apiKey: string };

/**
 * Stage 2's backend selection, which `cogmo skills` shares. The sandbox is
 * opt-in by backend: `local-docker` (the default) requires `SANDBOX_RUNTIME`,
 * and `daytona` requires `daytona_api_key` in the encrypted secrets table.
 * No silent fallback.
 */
async function selectSandboxBackend(
  core: Pick<CoreDeps, "runInTx" | "secretsStore">,
  config: SandboxConfig,
): Promise<SandboxBackendChoice> {
  return match(config.SANDBOX_BACKEND)
    .returnType<Promise<SandboxBackendChoice>>()
    .with("local-docker", async () =>
      config.SANDBOX_RUNTIME
        ? {
            backend: "local-docker",
            runtime: config.SANDBOX_RUNTIME,
            allowRootfulDaemon: config.SANDBOX_ALLOW_ROOTFUL_DAEMON,
          }
        : { backend: "none", reason: "runtime_unset" },
    )
    .with("daytona", async () => {
      const apiKey = await core.runInTx((trx) =>
        core.secretsStore.getSecret(trx, DAYTONA_API_KEY_SECRET),
      );
      return apiKey
        ? { backend: "daytona", apiKey }
        : { backend: "none", reason: "daytona_key_absent" };
    })
    .exhaustive();
}

/** A Docker daemon the sandbox runs containers on. */
interface SandboxDaemon {
  /** The daemon's role and the setting that selects it, as the boot error and warning name it. */
  name: string;
  /** Whether the daemon runs rootless, or why that couldn't be read; `signal` ends the read. */
  readRootless(signal: AbortSignal): Promise<Result<boolean, string>>;
}

/** The daemon task containers run on: the one dockerode reaches from `DOCKER_HOST`. */
function taskDaemon(docker: Docker): SandboxDaemon {
  // dockerode's `info` takes `{ abortSignal }`, which @types/dockerode doesn't declare.
  const info: (opts: { abortSignal: AbortSignal }) => Promise<unknown> = docker.info.bind(docker);
  return {
    name: "the daemon task containers run on (DOCKER_HOST)",
    readRootless: async (signal) =>
      ResultAsync.fromPromise(info({ abortSignal: signal }), describeError).andThen((body) =>
        rootlessFromInfo(body).mapErr(({ message }) => `GET /info answered 200 with ${message}`),
      ),
  };
}

/**
 * The daemon the proxy forwards children to, read as the proxy reads it:
 * over `SANDBOX_HOST_DOCKER_SOCKET` alone. dockerode would prefer a TCP
 * `DOCKER_HOST` to a `socketPath`.
 */
function proxyDaemon(socketPath: string): SandboxDaemon {
  return {
    name: `the daemon the proxy forwards to (SANDBOX_HOST_DOCKER_SOCKET=${socketPath})`,
    readRootless: async (signal) =>
      (await fetchRootless(socketPath, signal)).mapErr(({ message }) => message),
  };
}

/**
 * Refuse a Docker daemon running as root unless `allowRootful`, which warns
 * instead. A container that escapes a rootless daemon lands on the daemon's
 * user, one that escapes a rootful daemon on host root (design/sandbox.md →
 * Runtime). Every daemon is checked: two settings reaching the same daemon
 * read the same answer. Each read ends at the boot probe deadline, so a
 * daemon that never answers fails boot instead of holding it. The deadline
 * holds over a transport that ignores the read's signal, as dockerode's SSH
 * agent does while `docker system dial-stdio` is unanswered: the read is
 * abandoned and its outcome dropped. A daemon whose mode can't be read is
 * refused whatever `allowRootful` says: the flag accepts a daemon known to
 * run as root, not one nothing is known about. Runs before the backend
 * inserts its instance row.
 */
async function checkRootlessDaemons(
  daemons: ReadonlyArray<SandboxDaemon>,
  allowRootful: boolean,
  clock: BootClock,
): Promise<void> {
  const unanswered = `GET /info gave no answer within ${BOOT_PROBE_DEADLINE_MS / 1000}s`;
  const reads = await Promise.all(
    daemons.map(async ({ name, readRootless }) => {
      const deadline = clock.timeout(BOOT_PROBE_DEADLINE_MS);
      const answer = await abortable(readRootless(deadline), deadline).catch(
        (cause: unknown): Result<boolean, string> => {
          // `readRootless` reports failures as values: anything else is a bug.
          if (!deadline.aborted) throw cause;
          return err(unanswered);
        },
      );
      return answer
        .map((rootless) => ({ name, rootless }))
        .mapErr((reason) => `${name}: ${reason}`);
    }),
  );
  const read = Result.combineWithAllErrors(reads);
  if (read.isErr()) {
    throw new BootCheckError(
      `Could not read whether a Docker daemon runs rootless: ${read.error.join("; ")}`,
    );
  }
  const rootful = read.value.filter((daemon) => !daemon.rootless).map((daemon) => daemon.name);
  if (rootful.length === 0) return;
  if (!allowRootful) {
    throw new BootCheckError(
      "Docker daemon running as root (no name=rootless among its /info SecurityOptions): " +
        `${rootful.join("; ")}. A container that escapes one reaches host root. Run the sandbox ` +
        "on a rootless daemon, or set SANDBOX_ALLOW_ROOTFUL_DAEMON=true to accept a rootful one.",
    );
  }
  logger.warn(
    { rootfulDaemons: rootful },
    "SANDBOX_ALLOW_ROOTFUL_DAEMON: the sandbox runs on a Docker daemon running as root, " +
      "where a container that escapes reaches host root",
  );
}

/**
 * Fire-and-forget orphan reaping. The per-minute sandbox reaper (local-docker)
 * and per-task TTL deletes (both backends) cover ongoing orphans; the boot-
 * time pass only matters for containers labelled with a *prior* instance id
 * that the periodic reaper would also catch on its next tick. Deferring it
 * keeps `cogmo serve` startup independent of how many orphan containers the
 * daemon happens to be carrying.
 */
export function scheduleReconcileCrashedInstances(client: SandboxClient, instanceId: string): void {
  const backendLabel = client.backendId;
  void client.reconcileCrashedInstances(instanceId).then(
    ({ orphansReaped }) => {
      if (orphansReaped > 0) {
        logger.warn(
          { orphansReaped, backendLabel },
          "reaped orphan sandboxes from prior instance(s)",
        );
      }
    },
    (err: unknown) => {
      logger.error(
        { err, instanceId, backendLabel },
        "background reconcileCrashedInstances failed",
      );
    },
  );
}

/**
 * Stage 2: sandbox client + crash-instance reconciliation. Inserts a row
 * into `cogmo_instances` (local-docker backend) so other Cogmo processes
 * can see this instance is live, then schedules an asynchronous pass that
 * reaps any container labeled with a dead instance id and then closes those
 * instance rows, so the reaper's orphan pass retries what the pass could not
 * kill. The reaping is fire-and-forget — see
 * `scheduleReconcileCrashedInstances`. Only `cogmo serve` should call this
 * stage, and only one per database — running it from a one-shot CLI, or from
 * a second live process, reaps the live `cogmo serve`'s coding-task
 * containers and closes its instance row, after which the orphan pass kills
 * every container it creates (no liveness check on other instance rows).
 *
 * Returns `NO_SANDBOX` (all-null) when the configured backend is
 * unavailable: `local-docker` requires `SANDBOX_RUNTIME`; `daytona`
 * requires `daytona_api_key` in the encrypted secrets table.
 */
export async function bootstrapSandbox(
  core: CoreDeps,
  opts: BootstrapOptions = {},
): Promise<SandboxDeps> {
  // Test-only injection — see `BootstrapOptions.sandboxClientOverride`
  // for shape + intent. `sandboxDocker` stays null because the override
  // may not be a Docker-based backend; the reaper Inngest function is
  // local-docker-specific (queries the daemon via dockerode) and skips
  // registration when `sandboxDocker === null`.
  if (opts.sandboxClientOverride) {
    const sandbox = opts.sandboxClientOverride;
    const sandboxInstanceId = randomUUID();
    scheduleReconcileCrashedInstances(sandbox, sandboxInstanceId);
    logger.info(
      { backendId: sandbox.backendId, instanceId: sandboxInstanceId },
      "sandbox client override active (test-only)",
    );
    return {
      sandbox,
      codingSandbox: sandbox,
      sandboxInstanceId,
      sandboxDocker: null,
      sandboxVolumeNameLock: null,
    };
  }
  // Both backends are coding-capable: local-docker via host-bind-mount
  // worktrees, daytona via git-as-transport (`cogmo/run/<task-id>` push
  // → sandbox-side clone). `codingSandbox` is the same handle as
  // `sandbox` whenever a backend is configured; the orchestrator
  // branches on `capabilities.workingTreeTransport`, not backend
  // identity. The split exists because the reaper Inngest function
  // remains local-docker-specific (queries the Docker daemon).
  return match(await selectSandboxBackend(core, env))
    .returnType<Promise<SandboxDeps>>()
    .with({ backend: "none" }, async ({ reason }) => {
      match(reason)
        .with("runtime_unset", () =>
          logger.info(
            "SANDBOX_RUNTIME unset — sandbox module disabled (coding-delegation unavailable)",
          ),
        )
        .with("daytona_key_absent", () =>
          logger.warn(
            `SANDBOX_BACKEND=daytona but \`${DAYTONA_API_KEY_SECRET}\` secret is absent — sandbox disabled. Run \`cogmo setup\` to add it.`,
          ),
        )
        .exhaustive();
      return NO_SANDBOX;
    })
    .with({ backend: "local-docker" }, (choice) =>
      bootstrapLocalDocker(core, choice, opts.bootClockOverride ?? systemBootClock),
    )
    .with({ backend: "daytona" }, ({ apiKey }) => bootstrapDaytona(apiKey))
    .exhaustive();
}

/** Stage 2 on Local-Docker: the instance row, the socket proxy, and the crash reconcile. */
async function bootstrapLocalDocker(
  core: CoreDeps,
  { runtime, allowRootfulDaemon }: LocalDockerChoice,
  clock: BootClock,
): Promise<SandboxDeps> {
  // Fail-fast: both dirs receive per-task writes (proxy sockets,
  // askpass material) and a permission problem on either surfaces as
  // a generic EACCES on the first task otherwise. Askpass is also
  // needed on the daytona backend (host-side `provisionAskpass` writes
  // the files that `askpass-upload.ts` then uploads via the SDK), so
  // that probe runs in both branches.
  await Promise.all([
    checkDirWritable(env.SANDBOX_PROXY_SOCKET_DIR, "SANDBOX_PROXY_SOCKET_DIR"),
    checkDirWritable(env.SANDBOX_ASKPASS_DIR, "SANDBOX_ASKPASS_DIR"),
  ]);
  const docker = new Docker();
  // The proxy forwards children to its own socket, which may reach another
  // daemon than `DOCKER_HOST` does.
  await checkRootlessDaemons(
    [taskDaemon(docker), proxyDaemon(env.SANDBOX_HOST_DOCKER_SOCKET)],
    allowRootfulDaemon,
    clock,
  );
  const volumeNameLock = new InMemoryVolumeNameLock();
  const instance = await core.runInTx((trx) =>
    core.sandboxStore.insertInstance(trx, { host: hostname(), pid: process.pid }),
  );
  const proxy = await CogmoSocketProxy.create({
    socketDir: env.SANDBOX_PROXY_SOCKET_DIR,
    hostDockerSocket: env.SANDBOX_HOST_DOCKER_SOCKET,
    containerRows: storeContainerRows({ store: core.sandboxStore, runInTx: core.runInTx }),
    childContainers: storeChildContainers({
      store: core.sandboxStore,
      runInTx: core.runInTx,
      docker,
    }),
    taskNetworks: storeTaskNetworks({ store: core.sandboxStore, runInTx: core.runInTx, docker }),
    taskVolumes: storeTaskVolumes({ store: core.sandboxStore, runInTx: core.runInTx, docker }),
    volumeNameLock,
    skillsDepsVolume: env.COGMO_SKILLS_DEPS_VOLUME,
  });
  const localDocker = await createSandboxBackend({
    backend: "local-docker",
    docker,
    store: core.sandboxStore,
    runInTx: core.runInTx,
    runtime,
    instanceId: instance.id,
    volumeNameLock,
    proxy,
    askpassBaseDir: env.SANDBOX_ASKPASS_DIR,
  });
  const codingSandbox = localDocker;
  scheduleReconcileCrashedInstances(localDocker, instance.id);
  logger.info(
    {
      runtime,
      instanceId: instance.id,
      proxySocketDir: env.SANDBOX_PROXY_SOCKET_DIR,
    },
    "local-docker sandbox initialized",
  );
  return {
    sandbox: localDocker,
    codingSandbox,
    sandboxInstanceId: instance.id,
    sandboxDocker: docker,
    sandboxVolumeNameLock: volumeNameLock,
  };
}

/** Stage 2 on Daytona: the client, the crash reconcile and the image warm. */
async function bootstrapDaytona(apiKey: string): Promise<SandboxDeps> {
  // Host-side: `provisionAskpass` writes the per-task files that
  // `askpass-upload.ts` then ships into the daytona sandbox.
  await checkDirWritable(env.SANDBOX_ASKPASS_DIR, "SANDBOX_ASKPASS_DIR");
  // Daytona needs a process-run id for label-stamping orphan
  // detection in a future reconcile pass. We don't insert into
  // sandbox_instances (that table FK's to local-docker
  // `containers`) — just generate one for symmetry with the
  // local-docker `cogmo.instance` label.
  const sandboxInstanceId = randomUUID();
  const sandbox = await createSandboxBackend({
    backend: "daytona",
    apiKey,
    instanceId: sandboxInstanceId,
    ...(env.DAYTONA_API_URL && { apiUrl: env.DAYTONA_API_URL }),
    ...(env.DAYTONA_ORGANIZATION_ID && { organizationId: env.DAYTONA_ORGANIZATION_ID }),
  });
  scheduleReconcileCrashedInstances(sandbox, sandboxInstanceId);
  // Fire-and-forget snapshot prewarm so the first coding-delegation /
  // container skill task doesn't pay the multi-minute Daytona
  // snapshot-build latency in its own request budget. Concurrent
  // task arrivals share the in-flight promise via
  // `ensureImagePresent`'s memoisation. Failures evict the cache so
  // the task path retries on its own.
  // Pair each image with its consumer's limits — baked into the
  // snapshot at warm time; the `daytona.create({ snapshot })` path
  // has no per-session override.
  scheduleSandboxImageWarm(sandbox, [
    { image: env.COGMO_DEVBASE_IMAGE, resourceLimits: DEFAULT_CODING_RESOURCE_LIMITS },
    { image: env.COGMO_SKILLS_IMAGE, resourceLimits: SKILLS_DEFAULT_RESOURCE_LIMITS },
  ]);
  logger.info(
    {
      instanceId: sandboxInstanceId,
      apiUrl: env.DAYTONA_API_URL ?? "https://app.daytona.io/api",
    },
    "daytona sandbox initialized",
  );
  return {
    sandbox,
    codingSandbox: sandbox,
    sandboxInstanceId,
    sandboxDocker: null,
    sandboxVolumeNameLock: null,
  };
}

/** The process whose `SIGINT` or `SIGTERM` closes the CLI sandbox's instance row. */
interface CliExitSignals {
  once(signal: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code: number): void;
}

/** What `bootstrapCliSandbox` reads and runs. */
export interface CliSandboxOptions {
  /** The backend configuration: `env`, which stage 2 selects from too. */
  config: SandboxConfig;
  /** Builds the backend's client: `createSandboxBackend`. */
  createBackend(opts: SandboxBackendOptions): Promise<SandboxClient>;
  signals: CliExitSignals;
}

/** The sandbox `cogmo skills` builds (design/skills.md → Register-time CPython checks → The CLI's sandbox). */
export interface CliSandbox {
  /**
   * Where register's and approve's sessions run, built when the first of
   * them starts; null when no backend is configured.
   */
  sandbox: SessionSandbox | null;
  /** Close the instance row the client inserted, if it did. Idempotent; never rejects. */
  close(): Promise<void>;
}

/**
 * The sandbox client `cogmo skills` builds: stage 2's backend selection, and
 * none of `bootstrapSandbox`'s serve-only work. It schedules no crash
 * reconcile, which would close serve's instance row and reap serve's
 * containers; registers no reaper; warms no image; and creates no Docker
 * socket proxy or askpass directory, so its sessions mount no Docker socket.
 * The client is built when register or approve first creates a session, so
 * `list` and the other commands never touch a sandbox. On Local-Docker,
 * building it inserts this process's own `cogmo_instances` row, which keeps
 * serve's orphan pass off its sessions; `close` closes it when the command
 * ends, and a `SIGINT` or `SIGTERM` closes it before the process exits.
 */
export async function bootstrapCliSandbox(
  core: Pick<CoreDeps, "runInTx" | "secretsStore" | "sandboxStore">,
  opts: CliSandboxOptions,
): Promise<CliSandbox> {
  return match(await selectSandboxBackend(core, opts.config))
    .returnType<CliSandbox>()
    .with({ backend: "none" }, () => ({ sandbox: null, close: async () => {} }))
    .with({ backend: "local-docker" }, (choice) => localDockerCliSandbox(core, choice, opts))
    .with({ backend: "daytona" }, ({ apiKey }) => ({
      sandbox: lazySessionSandbox("daytona", DAYTONA_CAPABILITIES, () =>
        opts.createBackend({
          backend: "daytona",
          apiKey,
          instanceId: randomUUID(),
          ...(opts.config.DAYTONA_API_URL && { apiUrl: opts.config.DAYTONA_API_URL }),
          ...(opts.config.DAYTONA_ORGANIZATION_ID && {
            organizationId: opts.config.DAYTONA_ORGANIZATION_ID,
          }),
        }),
      ),
      close: async () => {},
    }))
    .exhaustive();
}

/**
 * The CLI's Local-Docker client. Building it checks the daemon as serve's
 * boot does, then inserts the process's own records: its `cogmo_instances`
 * row, which labels every container the client creates. This is also the
 * seam for the `[proposed]` `serve_instances` row (design/skills.md → Data
 * model), which no table holds yet.
 */
function localDockerCliSandbox(
  core: Pick<CoreDeps, "runInTx" | "sandboxStore">,
  { runtime, allowRootfulDaemon }: LocalDockerChoice,
  opts: CliSandboxOptions,
): CliSandbox {
  /** The open instance row, and the close every caller awaits once one starts. */
  let row: { id: string; closing: Promise<void> | null } | null = null;
  const closeRow = async (id: string): Promise<void> => {
    try {
      await core.runInTx((tx) => core.sandboxStore.closeInstance(tx, id));
    } catch (e) {
      logger.warn(
        { instanceId: id, err: describeError(e) },
        "cli sandbox: instance row not closed",
      );
    }
  };
  // A signal during the command's own close awaits the same transaction, so
  // the process never exits with the row open.
  const close = (): Promise<void> => {
    if (row === null) return Promise.resolve();
    row.closing ??= closeRow(row.id);
    return row.closing;
  };
  let listening = false;
  const closeOnSignals = (): void => {
    if (listening) return;
    listening = true;
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGTERM", 143],
    ] as const) {
      opts.signals.once(signal, () => {
        void close().finally(() => opts.signals.exit(code));
      });
    }
  };
  const sandbox = lazySessionSandbox("local-docker", LOCAL_DOCKER_CAPABILITIES, async () => {
    const docker = new Docker();
    // No proxy: the CLI's sessions mount no Docker socket.
    await checkRootlessDaemons([taskDaemon(docker)], allowRootfulDaemon, systemBootClock);
    const instance = await core.runInTx((tx) =>
      core.sandboxStore.insertInstance(tx, { host: hostname(), pid: process.pid }),
    );
    row = { id: instance.id, closing: null };
    closeOnSignals();
    try {
      return await opts.createBackend({
        backend: "local-docker",
        docker,
        store: core.sandboxStore,
        runInTx: core.runInTx,
        runtime,
        instanceId: instance.id,
        // The CLI runs no proxy and no reaper, so its sessions' cascades are the lock's only holders.
        volumeNameLock: new InMemoryVolumeNameLock(),
      });
    } catch (e) {
      // No container carries the row's id yet; the next attempt inserts its own.
      await close();
      row = null;
      throw e;
    }
  });
  return { sandbox, close };
}

/**
 * A {@link SessionSandbox} whose client `build` makes on first use; a build
 * that fails is retried by the next call.
 */
function lazySessionSandbox(
  backendId: string,
  capabilities: Readonly<SandboxCapabilities>,
  build: () => Promise<SandboxClient>,
): SessionSandbox {
  let client: Promise<SandboxClient> | undefined;
  const built = (): Promise<SandboxClient> => {
    client ??= build().catch((e: unknown) => {
      client = undefined;
      throw e;
    });
    return client;
  };
  return {
    backendId,
    capabilities,
    ensureImagePresent: async (image, limits) => (await built()).ensureImagePresent(image, limits),
    create: async (spec) => (await built()).create(spec),
    delete: async (session) => (await built()).delete(session),
  };
}
