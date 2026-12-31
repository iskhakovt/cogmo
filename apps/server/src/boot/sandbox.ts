/**
 * Stage 2: the sandbox client, its instance row, and the background passes
 * boot starts on it; and the client `cogmo skills` builds without them.
 */

import { hostname } from "node:os";
import Docker from "dockerode";
import { err, Result, ResultAsync } from "neverthrow";
import { match } from "ts-pattern";
import { env } from "../env.js";
import { logger } from "../logger.js";
import { warnUnlabelledVenvsVolume } from "../sandbox/check-venvs-volume.js";
import { createSandboxBackend, type SandboxBackendOptions } from "../sandbox/factory.js";
import {
  CogmoSocketProxy,
  type SandboxClient,
  type SandboxSession,
  type SessionSandbox,
} from "../sandbox/index.js";
import { fetchDaemonInfo } from "../sandbox/proxy/daemon-lookups.js";
import { type DaemonInfo, daemonFromInfo, OCI_RUNTIME } from "../sandbox/runtime.js";
import { storeChildContainers } from "../sandbox/store-child-containers.js";
import { storeContainerRows } from "../sandbox/store-container-rows.js";
import { storeTaskNetworks } from "../sandbox/store-task-networks.js";
import { storeTaskVolumes } from "../sandbox/store-task-volumes.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import { abortable } from "../util/abortable.js";
import { describeError } from "../util/describe-error.js";
import { loggableError } from "../util/loggable-error.js";
import {
  BOOT_PROBE_DEADLINE_MS,
  BootCheckError,
  type BootClock,
  checkDirWritable,
  systemBootClock,
} from "./checks.js";
import {
  type BootstrapOptions,
  type CoreDeps,
  NO_SANDBOX,
  type SandboxDeps,
  type ServeCoreDeps,
} from "./stages.js";

/** The backend configuration stage 2 selects from: `env`'s. */
type SandboxConfig = Pick<typeof env, "SANDBOX_RUNTIME" | "SANDBOX_ALLOW_ROOTFUL_DAEMON">;

/** A Local-Docker backend's configuration. */
interface LocalDockerChoice {
  backend: "local-docker";
  /** `SANDBOX_ALLOW_ROOTFUL_DAEMON`: start on a daemon running as root, with a warning. */
  allowRootfulDaemon: boolean;
}

/** The backend stage 2's selection picks: Local-Docker, or none when `SANDBOX_RUNTIME` is unset. */
type SandboxBackendChoice = { backend: "none" } | LocalDockerChoice;

/**
 * Stage 2's backend selection, which `cogmo skills` shares. The sandbox is
 * opt-in: Local-Docker requires `SANDBOX_RUNTIME`. No silent fallback.
 */
function selectSandboxBackend(config: SandboxConfig): SandboxBackendChoice {
  return config.SANDBOX_RUNTIME
    ? { backend: "local-docker", allowRootfulDaemon: config.SANDBOX_ALLOW_ROOTFUL_DAEMON }
    : { backend: "none" };
}

/** A Docker daemon the sandbox runs containers on. */
interface SandboxDaemon {
  /** The daemon's role and the setting that selects it, as the boot error and warning name it. */
  name: string;
  /** What the daemon says of itself, or why that couldn't be read; `signal` ends the read. */
  readInfo(signal: AbortSignal): Promise<Result<DaemonInfo, string>>;
}

/** What a daemon said of itself, under its name. */
type CheckedDaemon = DaemonInfo & Pick<SandboxDaemon, "name">;

/** The daemon task containers run on: the one dockerode reaches from `DOCKER_HOST`. */
function taskDaemon(docker: Docker): SandboxDaemon {
  // dockerode's `info` takes `{ abortSignal }`, which @types/dockerode doesn't declare.
  const info: (opts: { abortSignal: AbortSignal }) => Promise<unknown> = docker.info.bind(docker);
  return {
    name: "the daemon task containers run on (DOCKER_HOST)",
    readInfo: async (signal) =>
      ResultAsync.fromPromise(info({ abortSignal: signal }), describeError).andThen((body) =>
        daemonFromInfo(body).mapErr(({ message }) => `GET /info answered 200 with ${message}`),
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
    readInfo: async (signal) =>
      (await fetchDaemonInfo(socketPath, signal)).mapErr(({ message }) => message),
  };
}

/**
 * Refuse a Docker daemon running as root unless `allowRootful`, which warns
 * instead (design/sandbox.md → Runtime). Each read ends at the boot probe
 * deadline, even over a transport that ignores its signal (`abortable`). A
 * daemon whose mode can't be read is refused whatever `allowRootful` says.
 * Resolves to what each daemon said, in their order.
 */
async function checkRootlessDaemons(
  daemons: ReadonlyArray<SandboxDaemon>,
  allowRootful: boolean,
  clock: BootClock,
): Promise<ReadonlyArray<CheckedDaemon>> {
  const unanswered = `GET /info gave no answer within ${BOOT_PROBE_DEADLINE_MS / 1000}s`;
  const reads = await Promise.all(
    daemons.map(async ({ name, readInfo }) => {
      const deadline = clock.timeout(BOOT_PROBE_DEADLINE_MS);
      const answer = await abortable(readInfo(deadline), deadline).catch(
        (cause: unknown): Result<DaemonInfo, string> => {
          // `readInfo` reports failures as values: anything else is a bug.
          if (!deadline.aborted) throw cause;
          return err(unanswered);
        },
      );
      return answer.map((info) => ({ name, ...info })).mapErr((reason) => `${name}: ${reason}`);
    }),
  );
  const read = Result.combineWithAllErrors(reads);
  if (read.isErr()) {
    throw new BootCheckError(
      `Could not read whether a Docker daemon runs rootless: ${read.error.join("; ")}`,
    );
  }
  const rootful = read.value.filter((daemon) => !daemon.rootless).map((daemon) => daemon.name);
  if (rootful.length === 0) return read.value;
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
  return read.value;
}

/**
 * Refuse to run tasks on one daemon and their children on another: cleanup,
 * the reaper and the caps reach only the first, so a child on the other would
 * outlive its task (design/sandbox.md → Runtime). A daemon that gives no id
 * can't be told from another, so it is refused too.
 */
function assertOneDaemon(daemons: ReadonlyArray<CheckedDaemon>): void {
  const fix = "Set DOCKER_HOST and SANDBOX_HOST_DOCKER_SOCKET to reach the same Docker daemon.";
  const nameless = daemons.filter(({ id }) => id === null).map(({ name }) => name);
  if (nameless.length > 0) {
    throw new BootCheckError(
      `Could not tell whether the sandbox runs on one Docker daemon: GET /info gives no ID on ${nameless.join("; ")}. ${fix}`,
    );
  }
  if (new Set(daemons.map(({ id }) => id)).size === 1) return;
  throw new BootCheckError(
    `The sandbox would run on more than one Docker daemon: ${daemons.map(({ name, id }) => `${name} is ${id}`).join("; ")}. ` +
      `A container a task starts would outlive the task and its limits. ${fix}`,
  );
}

/**
 * Check the Docker daemons stage 2 will run on, ahead of stage 1: a refusal
 * then comes before the migrations, and the previous release can start again
 * on the same database. Resolves to the client that passed, which stage 2
 * runs on: without `DOCKER_HOST`, a second client could pick another socket.
 * Null, with nothing checked, when stage 2 selects no backend or a test
 * brings its own client.
 */
export async function checkSandboxDaemons(opts: BootstrapOptions = {}): Promise<Docker | null> {
  if (opts.sandboxClientOverride) return null;
  return match(selectSandboxBackend(env))
    .returnType<Promise<Docker | null>>()
    .with({ backend: "none" }, async () => null)
    .with({ backend: "local-docker" }, async ({ allowRootfulDaemon }) => {
      const docker = new Docker();
      // The proxy forwards children to its own socket, which may reach another
      // daemon than `DOCKER_HOST` does.
      const daemons = await checkRootlessDaemons(
        [taskDaemon(docker), proxyDaemon(env.SANDBOX_HOST_DOCKER_SOCKET)],
        allowRootfulDaemon,
        opts.bootClockOverride ?? systemBootClock,
      );
      assertOneDaemon(daemons);
      return docker;
    })
    .exhaustive();
}

/**
 * Fire-and-forget orphan reaping. The per-minute sandbox reaper and per-task
 * TTL deletes cover ongoing orphans; the boot-
 * time pass only matters for containers labelled with a *prior* instance id
 * that the periodic reaper would also catch on its next tick. Deferring it
 * keeps `cogmo serve` startup independent of how many orphan containers the
 * daemon happens to be carrying.
 */
export function scheduleReconcileCrashedInstances(client: SandboxClient, instanceId: string): void {
  void client.reconcileCrashedInstances(instanceId).then(
    ({ orphansReaped }) => {
      if (orphansReaped > 0) {
        logger.warn({ orphansReaped }, "reaped orphan sandboxes from prior instance(s)");
      }
    },
    (err: unknown) => {
      logger.error({ err, instanceId }, "background reconcileCrashedInstances failed");
    },
  );
}

/**
 * Stage 2: sandbox client + crash-instance reconciliation. Inserts a row
 * into `cogmo_instances` so other Cogmo processes can see this instance is
 * live, then schedules an asynchronous pass that
 * reaps any container labeled with a dead instance id and then closes those
 * instance rows, so the reaper's orphan pass retries what the pass could not
 * kill. The reaping is fire-and-forget — see
 * `scheduleReconcileCrashedInstances`. Only `cogmo serve` should call this
 * stage, and only one per database — running it from a one-shot CLI, or from
 * a second live process, reaps the live `cogmo serve`'s coding-task
 * containers and closes its instance row, after which the orphan pass kills
 * every container it creates (no liveness check on other instance rows).
 *
 * `docker` is what {@link checkSandboxDaemons} resolved to. Returns
 * `NO_SANDBOX` (all-null) when it is null, as it is with `SANDBOX_RUNTIME` unset.
 */
export async function bootstrapSandbox(
  core: ServeCoreDeps,
  docker: Docker | null,
  opts: BootstrapOptions = {},
): Promise<SandboxDeps> {
  // Test-only injection — see `BootstrapOptions.sandboxClientOverride`
  // for shape + intent. `sandboxDocker` stays null because the override
  // brings no Docker handle, and the reaper, which queries the daemon
  // through one, does nothing without it.
  if (opts.sandboxClientOverride) {
    const { client: sandbox, instanceId: sandboxInstanceId } = opts.sandboxClientOverride;
    scheduleReconcileCrashedInstances(sandbox, sandboxInstanceId);
    logger.info({ instanceId: sandboxInstanceId }, "sandbox client override active (test-only)");
    return {
      sandbox,
      codingSandbox: sandbox,
      sandboxInstanceId,
      sandboxDocker: null,
      sandboxVolumeNameLock: null,
    };
  }
  if (docker === null) {
    logger.info("SANDBOX_RUNTIME unset — sandbox module disabled (coding-delegation unavailable)");
    return NO_SANDBOX;
  }
  return bootstrapLocalDocker(core, docker);
}

/** Stage 2 on Local-Docker: the instance row, the socket proxy, and the crash reconcile. */
async function bootstrapLocalDocker(core: ServeCoreDeps, docker: Docker): Promise<SandboxDeps> {
  // Fail-fast: both dirs receive per-task writes (proxy sockets,
  // askpass material) and a permission problem on either surfaces as
  // a generic EACCES on the first task otherwise.
  await Promise.all([
    checkDirWritable(env.SANDBOX_PROXY_SOCKET_DIR, "SANDBOX_PROXY_SOCKET_DIR"),
    checkDirWritable(env.SANDBOX_ASKPASS_DIR, "SANDBOX_ASKPASS_DIR"),
  ]);
  await warnUnlabelledVenvsVolume(docker, env.COGMO_SKILLS_DEPS_VOLUME);
  const volumeNameLock = new InMemoryVolumeNameLock();
  const instance = await core.runInTx((trx) =>
    core.sandboxStore.insertInstance(trx, {
      host: hostname(),
      pid: process.pid,
      serveInstanceId: core.serveInstanceId,
    }),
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
    docker,
    store: core.sandboxStore,
    runInTx: core.runInTx,
    instanceId: instance.id,
    volumeNameLock,
    proxy,
    askpassBaseDir: env.SANDBOX_ASKPASS_DIR,
    socketDir: env.SANDBOX_PROXY_SOCKET_DIR,
  });
  const codingSandbox = localDocker;
  scheduleReconcileCrashedInstances(localDocker, instance.id);
  logger.info(
    {
      runtime: OCI_RUNTIME,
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

/** The sandbox `cogmo skills` builds (design/skills-deploy.md → Register-time CPython checks → The CLI's sandbox). */
export interface CliSandbox {
  /**
   * Where register's and approve's sessions run, built when the first of
   * them starts; null when no backend is configured.
   */
  sandbox: SessionSandbox | null;
  /**
   * Wait up to {@link OPEN_SESSIONS_GRACE_MS} for sessions not yet deleted,
   * one still starting included, to be deleted by their callers, then close
   * the instance row the client inserted, if it did. Idempotent; never rejects.
   */
  close(): Promise<void>;
}

/**
 * How long a command's close waits for sessions not yet deleted: an approve
 * that stops waiting at its compile deadline leaves the compile to delete a
 * session that starts late.
 */
const OPEN_SESSIONS_GRACE_MS = 30_000;

/**
 * The sandbox client `cogmo skills` builds: stage 2's backend selection, and
 * none of `bootstrapSandbox`'s serve-only work. It schedules no crash
 * reconcile, which would close serve's instance row and reap serve's
 * containers; registers no reaper; and creates no Docker
 * socket proxy or askpass directory, so its sessions mount no Docker socket.
 * The client is built when register or approve first creates a session, so
 * `list` and the other commands never touch a sandbox. On Local-Docker,
 * building it inserts this process's `serve_instances` row, once, then its
 * own `cogmo_instances` row, which keeps serve's orphan pass off its sessions;
 * `close` closes the latter when the command ends, and a `SIGINT` or `SIGTERM`
 * closes it before the process exits.
 */
export async function bootstrapCliSandbox(
  core: Pick<CoreDeps, "runInTx" | "sandboxStore" | "serveStore">,
  opts: CliSandboxOptions,
): Promise<CliSandbox> {
  return match(selectSandboxBackend(opts.config))
    .returnType<CliSandbox>()
    .with({ backend: "none" }, () => ({ sandbox: null, close: async () => {} }))
    .with({ backend: "local-docker" }, (choice) => localDockerCliSandbox(core, choice, opts))
    .exhaustive();
}

/**
 * The CLI's Local-Docker client. Building it checks that its daemon is
 * rootless, as serve's boot does, then inserts the process's own records: its `serve_instances`
 * row (design/skills.md → Data model), which a retried build reuses, and its
 * `cogmo_instances` row, which labels every container the client creates.
 */
function localDockerCliSandbox(
  core: Pick<CoreDeps, "runInTx" | "sandboxStore" | "serveStore">,
  { allowRootfulDaemon }: LocalDockerChoice,
  opts: CliSandboxOptions,
): CliSandbox {
  /** The process's `serve_instances` row, once it is committed. */
  let serveInstanceId: string | null = null;
  /** The open instance row, and the close every caller awaits once one starts. */
  let row: { id: string; closing: Promise<void> | null } | null = null;
  const closeRow = async (id: string): Promise<void> => {
    try {
      await core.runInTx((tx) => core.sandboxStore.closeInstance(tx, id));
    } catch (e) {
      logger.warn(
        { instanceId: id, err: loggableError(e) },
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
  let client: SandboxClient | null = null;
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
  const { sandbox, awaitOpenSessions } = lazySessionSandbox(async () => {
    const docker = new Docker();
    // No proxy: the CLI's sessions mount no Docker socket.
    await checkRootlessDaemons([taskDaemon(docker)], allowRootfulDaemon, systemBootClock);
    const instance = await core.runInTx(async (tx) =>
      core.sandboxStore.insertInstance(tx, {
        host: hostname(),
        pid: process.pid,
        serveInstanceId: serveInstanceId ?? (await core.serveStore.insertInstance(tx)),
      }),
    );
    serveInstanceId = instance.serveInstanceId;
    row = { id: instance.id, closing: null };
    closeOnSignals();
    try {
      client = await opts.createBackend({
        docker,
        store: core.sandboxStore,
        runInTx: core.runInTx,
        instanceId: instance.id,
        // The CLI runs no proxy and no reaper, so its sessions' cascades are the lock's only holders.
        volumeNameLock: new InMemoryVolumeNameLock(),
        socketDir: env.SANDBOX_PROXY_SOCKET_DIR,
      });
      return client;
    } catch (e) {
      // No container carries the row's id yet; the next attempt inserts its own.
      await close();
      row = null;
      throw e;
    }
  });
  return {
    sandbox,
    close: async () => {
      await awaitOpenSessions();
      // Its egress sockets, before the row that keeps them from serve's orphan pass.
      await client?.shutdown();
      await close();
    },
  };
}

/**
 * A {@link SessionSandbox} whose client `build` makes on first use; a build
 * that fails is retried by the next call. `awaitOpenSessions` waits, up to
 * {@link OPEN_SESSIONS_GRACE_MS}, until every session started before it
 * is called has been deleted or failed to start.
 */
function lazySessionSandbox(build: () => Promise<SandboxClient>): {
  sandbox: SessionSandbox;
  awaitOpenSessions: () => Promise<void>;
} {
  let client: Promise<SandboxClient> | undefined;
  const built = (): Promise<SandboxClient> => {
    client ??= build().catch((e: unknown) => {
      client = undefined;
      throw e;
    });
    return client;
  };
  /** One per session started and not yet deleted; settles once it is deleted or its create fails. */
  const starting = new Set<Promise<void>>();
  const onDeleted = new Map<SandboxSession, () => void>();
  const awaitOpenSessions = async (): Promise<void> => {
    const pending = [...starting];
    if (pending.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const graceOver = new Promise<"grace_over">((resolve) => {
      timer = setTimeout(() => resolve("grace_over"), OPEN_SESSIONS_GRACE_MS);
    });
    const outcome = await Promise.race([Promise.all(pending), graceOver]);
    clearTimeout(timer);
    if (outcome === "grace_over") {
      logger.warn(
        { sessions: starting.size },
        "cli sandbox: a session not deleted at exit may outlive the command",
      );
    }
  };
  const sandbox: SessionSandbox = {
    ensureImagePresent: async (image, signal) => (await built()).ensureImagePresent(image, signal),
    create: async (spec) => {
      let settle: () => void = () => {};
      const done = new Promise<void>((resolve) => {
        settle = resolve;
      });
      starting.add(done);
      void done.then(() => starting.delete(done));
      try {
        const session = await (await built()).create(spec);
        onDeleted.set(session, settle);
        return session;
      } catch (e) {
        settle();
        throw e;
      }
    },
    delete: async (session) => {
      try {
        await (await built()).delete(session);
      } finally {
        onDeleted.get(session)?.();
        onDeleted.delete(session);
      }
    },
  };
  return { sandbox, awaitOpenSessions };
}
