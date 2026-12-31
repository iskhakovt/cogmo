import { mkdtemp, rm } from "node:fs/promises";
import * as http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { match, P } from "ts-pattern";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import type { env } from "../env.js";
import { logger } from "../logger.js";
import type { SandboxBackendOptions } from "../sandbox/factory.js";
import type { SandboxClient, SandboxSession, SessionSpec } from "../sandbox/index.js";
import { DrizzleSandboxStore } from "../sandbox/store/index.js";
import { cogmoInstances } from "../sandbox/store/schema.js";
import { LocalDockerSandboxClient } from "../sandbox/supervisor.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import { DrizzleServeStore } from "../serve/store/index.js";
import { serveInstances } from "../serve/store/schema.js";
import { expectDefined } from "../test/assertions.js";
import { failedStatement } from "../test/database-error.js";
import {
  type FakeDockerDaemon,
  respondJson,
  startFakeDockerDaemon,
} from "../test/fake-docker-daemon.js";
import { captureLogLines } from "../test/log-lines.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { BOOT_PROBE_DEADLINE_MS, systemBootClock } from "./checks.js";
import {
  bootstrapCliSandbox,
  bootstrapSandbox,
  checkSandboxDaemons,
  scheduleReconcileCrashedInstances,
} from "./sandbox.js";
import { NO_SANDBOX, type ServeCoreDeps } from "./stages.js";

/** The `env` keys a test sets; every other key reads the real `env`. */
const envOverrides = vi.hoisted(() => new Map<string, unknown>());
vi.mock("../env.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env.js")>();
  return {
    ...actual,
    env: new Proxy(actual.env, {
      get: (target, key, receiver) =>
        typeof key === "string" && envOverrides.has(key)
          ? envOverrides.get(key)
          : Reflect.get(target, key, receiver),
    }),
  };
});

function overrideEnv(values: Partial<typeof env>): void {
  for (const [key, value] of Object.entries(values)) envOverrides.set(key, value);
}

/**
 * How a fake daemon answers `GET /info`: with `name=rootless` among its
 * `SecurityOptions`, without it, with a 500, not at all, with
 * `SecurityOptions` set to a value that isn't a list of strings, or with a
 * 200 carrying `body` as it is.
 */
type DaemonMode =
  "rootless" | "rootful" | "unreadable" | "silent" | { malformed: unknown } | { body: string };
/** The `ID` of the daemon both settings reach. */
const DAEMON_ID = "7b0d1c3a-daemon";
/** What the proxy's daemon gives as its `ID`; undefined leaves the key out. */
let proxyDaemonId: unknown = DAEMON_ID;
/** The daemon task containers run on, which `DOCKER_HOST` names. */
let taskDaemonMode: DaemonMode = "rootless";
let taskDaemon: FakeDockerDaemon;
/** The daemon serve's proxy forwards to, which `SANDBOX_HOST_DOCKER_SOCKET` names. */
let proxyDaemonMode: DaemonMode = "rootless";
let proxyDaemon: FakeDockerDaemon;
/** Whether the daemons hold a volume of the venv volume's name, without Cogmo's label. */
let venvsVolumeExists = false;
let scratch: string;
let db: Database;
let tx: Transactor;
let closeDb: () => Promise<void>;
let core: Parameters<typeof bootstrapCliSandbox>[0];

/** Answers `GET /info` as `mode` says, and the container list a crash reconcile reads. */
function daemonApi(mode: () => DaemonMode, id: () => unknown) {
  return (
    req: { method?: string | undefined; url?: string | undefined },
    res: http.ServerResponse,
  ): void => {
    const path = new URL(req.url ?? "/", "http://daemon").pathname;
    if (req.method === "GET" && path === "/info") {
      const info = (securityOptions: unknown) =>
        respondJson(res, 200, {
          ID: id(),
          Runtimes: { runc: { path: "runc" } },
          SecurityOptions: securityOptions,
        });
      match(mode())
        .with("rootless", () => info(["name=seccomp,profile=builtin", "name=rootless"]))
        .with("rootful", () => info(["name=seccomp,profile=builtin"]))
        .with("unreadable", () => respondJson(res, 500, { message: "daemon error" }))
        // The request stays open until the client gives up or the daemon closes.
        .with("silent", () => undefined)
        .with({ body: P.string }, ({ body }) => {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(body);
        })
        .with({ malformed: P._ }, ({ malformed }) => info(malformed))
        .exhaustive();
      return;
    }
    if (req.method === "GET" && path === "/volumes/cogmo-skills-venvs" && venvsVolumeExists) {
      respondJson(res, 200, { Name: "cogmo-skills-venvs", Labels: null });
      return;
    }
    if (req.method === "GET" && path === "/containers/json") {
      respondJson(res, 200, []);
      return;
    }
    respondJson(res, 404, { message: `page not found: ${req.method} ${path}` });
  };
}

function startDaemon(
  socket: string,
  mode: () => DaemonMode,
  id: () => unknown,
): Promise<FakeDockerDaemon> {
  return startFakeDockerDaemon(join(scratch, socket), daemonApi(mode, id));
}

/** A daemon on loopback TCP, which `DOCKER_HOST=tcp://…` reaches. */
async function startTcpDaemon(mode: () => DaemonMode) {
  const answer = daemonApi(mode, () => DAEMON_ID);
  const paths: string[] = [];
  const server = http.createServer((req, res) => {
    paths.push(new URL(req.url ?? "/", "http://daemon").pathname);
    answer(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no TCP port");
  return {
    dockerHost: `tcp://127.0.0.1:${address.port}`,
    /** The path of every request received so far. */
    paths: (): ReadonlyArray<string> => [...paths],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

beforeAll(async () => {
  scratch = await mkdtemp(join(tmpdir(), "cogmo-boot-sandbox-"));
  taskDaemon = await startDaemon(
    "task.sock",
    () => taskDaemonMode,
    () => DAEMON_ID,
  );
  proxyDaemon = await startDaemon(
    "proxy.sock",
    () => proxyDaemonMode,
    () => proxyDaemonId,
  );
  ({ db, tx, close: closeDb } = await createTestDatabase());
  core = {
    runInTx: tx,
    sandboxStore: new DrizzleSandboxStore(),
    serveStore: new DrizzleServeStore(),
  };
});

beforeEach(() => {
  taskDaemonMode = "rootless";
  proxyDaemonMode = "rootless";
  proxyDaemonId = DAEMON_ID;
  // dockerode reads DOCKER_HOST when a client is constructed.
  vi.stubEnv("DOCKER_HOST", `unix://${taskDaemon.socketPath}`);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  envOverrides.clear();
  await truncateAll(db);
});

afterAll(async () => {
  await closeDb();
  await Promise.all([taskDaemon.close(), proxyDaemon.close()]);
  await rm(scratch, { recursive: true, force: true });
});

async function instances() {
  return db.select().from(cogmoInstances);
}

/** The ids of the processes recorded in `serve_instances`. */
async function processes(): Promise<string[]> {
  return (await db.select().from(serveInstances)).map((row) => row.id);
}

describe("scheduleReconcileCrashedInstances", () => {
  it("logs a warn with orphansReaped when reconcile returns a non-zero count", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    try {
      const client = mock<SandboxClient>();
      const reconcileResult = Promise.resolve({ orphansReaped: 3 });
      client.reconcileCrashedInstances.mockReturnValue(reconcileResult);

      scheduleReconcileCrashedInstances(client, "inst-1");

      // Drain the helper's `.then` microtask — `reconcileResult` is already
      // resolved, so a single await on it lets the registered callback fire
      // before our continuation observes the spy.
      await reconcileResult;
      await Promise.resolve();

      expect(client.reconcileCrashedInstances).toHaveBeenCalledWith("inst-1");
      expect(warnSpy).toHaveBeenCalledWith(
        { orphansReaped: 3 },
        "reaped orphan sandboxes from prior instance(s)",
      );
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("stays silent when reconcile reports zero orphans", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    try {
      const client = mock<SandboxClient>();
      const reconcileResult = Promise.resolve({ orphansReaped: 0 });
      client.reconcileCrashedInstances.mockReturnValue(reconcileResult);

      scheduleReconcileCrashedInstances(client, "inst-2");

      await reconcileResult;
      await Promise.resolve();

      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("logs an error and does not throw when reconcile rejects", async () => {
    const errorSpy = vi.spyOn(logger, "error");
    try {
      const client = mock<SandboxClient>();
      const reconcileErr = new Error("daemon unreachable");
      // Pre-handle the rejection inline so the bare-promise rejection
      // doesn't get logged by vitest's `unhandledRejection` listener — the
      // helper attaches its own onRejected handler downstream of this one,
      // but the test holds the mock-returned promise directly and needs
      // its own safety net.
      const reconcileResult = Promise.reject(reconcileErr);
      reconcileResult.catch(() => null);
      client.reconcileCrashedInstances.mockReturnValue(reconcileResult);

      expect(() => scheduleReconcileCrashedInstances(client, "inst-3")).not.toThrow();

      await reconcileResult.catch(() => null);
      await Promise.resolve();

      expect(errorSpy).toHaveBeenCalledWith(
        { err: reconcileErr, instanceId: "inst-3" },
        "background reconcileCrashedInstances failed",
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("checkSandboxDaemons and bootstrapSandbox", () => {
  /** `cogmo serve`'s core: stage 2 reads only the transactor and these two stores. */
  function serveCore(serveInstanceId: string): ServeCoreDeps {
    return Object.assign(mock<ServeCoreDeps>(), core, { serveInstanceId });
  }

  /** The row `cogmo serve`'s core stage inserts. */
  function serveProcess(): Promise<string> {
    return tx((trx) => core.serveStore.insertInstance(trx));
  }

  function localDockerEnv(): Partial<typeof env> {
    return {
      SANDBOX_RUNTIME: "runc",
      SANDBOX_ALLOW_ROOTFUL_DAEMON: false,
      SANDBOX_ASKPASS_DIR: join(scratch, "askpass"),
      SANDBOX_PROXY_SOCKET_DIR: join(scratch, "sockets"),
      SANDBOX_HOST_DOCKER_SOCKET: proxyDaemon.socketPath,
    };
  }

  /** How many requests each daemon has received so far. */
  function requestCounts() {
    return { task: taskDaemon.requests().length, proxy: proxyDaemon.requests().length };
  }

  it.each([
    {
      daemon: "the task daemon",
      modes: { task: "rootful", proxy: "rootless" },
      error: /\(DOCKER_HOST\).*SANDBOX_ALLOW_ROOTFUL_DAEMON=true/s,
    },
    {
      daemon: "the proxy's daemon",
      modes: { task: "rootless", proxy: "rootful" },
      error: /\(SANDBOX_HOST_DOCKER_SOCKET=.*SANDBOX_ALLOW_ROOTFUL_DAEMON=true/s,
    },
    {
      daemon: "the task daemon's unreadable /info",
      modes: { task: "unreadable", proxy: "rootless" },
      error: /\(DOCKER_HOST\).*daemon error/s,
    },
    {
      daemon: "the proxy daemon's unreadable /info",
      modes: { task: "rootless", proxy: "unreadable" },
      error: /\(SANDBOX_HOST_DOCKER_SOCKET=.*GET \/info answered 500/s,
    },
    {
      daemon: "both daemons' unreadable /info",
      modes: { task: "unreadable", proxy: "unreadable" },
      error:
        /\(DOCKER_HOST\): .*daemon error.*; the daemon the proxy forwards to \(SANDBOX_HOST_DOCKER_SOCKET=.*answered 500/s,
    },
  ] as const)("fails boot on $daemon", async ({ modes, error }) => {
    taskDaemonMode = modes.task;
    proxyDaemonMode = modes.proxy;
    overrideEnv(localDockerEnv());

    await expect(checkSandboxDaemons()).rejects.toThrow(error);
  });

  // An /info that can't be read says nothing about the daemon, so the flag
  // that accepts a rootful daemon doesn't accept it.
  it.each(
    [
      {
        daemon: "the task daemon",
        role: String.raw`the daemon task containers run on \(DOCKER_HOST\)`,
      },
      {
        daemon: "the proxy's daemon",
        role: String.raw`the daemon the proxy forwards to \(SANDBOX_HOST_DOCKER_SOCKET=[^)]*\)`,
      },
    ].flatMap(({ daemon, role }) =>
      [
        { answer: 'SecurityOptions "name=rootless"', mode: { malformed: "name=rootless" } },
        { answer: "SecurityOptions as an object", mode: { malformed: { name: "rootless" } } },
        { answer: "SecurityOptions as a number", mode: { malformed: 1 } },
        { answer: "no SecurityOptions", mode: { body: JSON.stringify({ Runtimes: {} }) } },
        { answer: "a body that is not JSON", mode: { body: "not json" } },
        { answer: "a JSON null", mode: { body: "null" } },
      ].flatMap(({ answer, mode }) =>
        [false, true].map((allowRootful) => ({ daemon, role, answer, mode, allowRootful })),
      ),
    ),
  )(
    "fails boot when $daemon answers /info with $answer, with SANDBOX_ALLOW_ROOTFUL_DAEMON=$allowRootful",
    async ({ daemon, role, mode, allowRootful }) => {
      if (daemon === "the task daemon") taskDaemonMode = mode;
      else proxyDaemonMode = mode;
      overrideEnv({ ...localDockerEnv(), SANDBOX_ALLOW_ROOTFUL_DAEMON: allowRootful });

      await expect(checkSandboxDaemons()).rejects.toThrow(
        new RegExp(`Could not read whether a Docker daemon runs rootless: (.*; )?${role}: `),
      );
    },
  );

  it.each([
    {
      daemon: "the task daemon",
      silent: () => taskDaemon,
      role: String.raw`the daemon task containers run on \(DOCKER_HOST\)`,
    },
    {
      daemon: "the proxy's daemon",
      silent: () => proxyDaemon,
      role: String.raw`the daemon the proxy forwards to \(SANDBOX_HOST_DOCKER_SOCKET=[^)]*\)`,
    },
  ])(
    "fails boot naming $daemon when its /info never answers, at the boot probe deadline",
    async ({ silent, role }) => {
      if (silent() === taskDaemon) taskDaemonMode = "silent";
      else proxyDaemonMode = "silent";
      const deadlines: AbortController[] = [];
      const timeout = vi.fn((_ms: number) => {
        const deadline = new AbortController();
        deadlines.push(deadline);
        return deadline.signal;
      });
      // Not even the flag accepts a daemon whose mode is unknown.
      overrideEnv({ ...localDockerEnv(), SANDBOX_ALLOW_ROOTFUL_DAEMON: true });
      const seen = silent().requests().length;

      const boot = checkSandboxDaemons({
        bootClockOverride: { ...systemBootClock, timeout },
      });
      await vi.waitFor(() =>
        expect(
          silent()
            .requests()
            .slice(seen)
            .map((r) => r.url),
        ).toContain("/info"),
      );
      for (const deadline of deadlines) {
        deadline.abort(new DOMException("the deadline passed", "TimeoutError"));
      }

      await expect(boot).rejects.toThrow(
        new RegExp(`${role}: GET /info gave no answer within ${BOOT_PROBE_DEADLINE_MS / 1000}s`),
      );
      expect(timeout.mock.calls).toEqual([[BOOT_PROBE_DEADLINE_MS], [BOOT_PROBE_DEADLINE_MS]]);
    },
  );

  // dockerode's SSH transport is such a read: it holds the request until
  // `docker system dial-stdio` answers, whatever the signal does.
  it.each([
    { after: "never settles", settle: (_reject: (cause: Error) => void) => undefined },
    {
      after: "rejects after the deadline",
      settle: (reject: (cause: Error) => void) => reject(new Error("socket hang up")),
    },
  ])(
    "fails boot at the deadline when the task daemon's read ignores the abort and $after",
    async ({ settle }) => {
      let reject: (cause: Error) => void = () => {};
      const info = vi.spyOn(Docker.prototype, "info").mockReturnValue(
        new Promise((_resolve, rejectInfo) => {
          reject = rejectInfo;
        }),
      );
      try {
        const deadline = new AbortController();
        overrideEnv(localDockerEnv());

        const boot = checkSandboxDaemons({
          bootClockOverride: { ...systemBootClock, timeout: () => deadline.signal },
        });
        await vi.waitFor(() => expect(info).toHaveBeenCalledTimes(1));
        deadline.abort(new DOMException("the deadline passed", "TimeoutError"));

        await expect(boot).rejects.toThrow(
          /the daemon task containers run on \(DOCKER_HOST\): GET \/info gave no answer/,
        );
        // The abandoned read settling later is no unhandled rejection: Vitest would fail the run.
        settle(reject);
        await new Promise((resolve) => setImmediate(resolve));
      } finally {
        info.mockRestore();
      }
    },
  );

  it("reads the proxy's daemon over its socket when DOCKER_HOST is TCP", async () => {
    const tcpDaemon = await startTcpDaemon(() => "rootless");
    try {
      vi.stubEnv("DOCKER_HOST", tcpDaemon.dockerHost);
      proxyDaemonMode = "rootful";
      overrideEnv(localDockerEnv());
      const seen = requestCounts();

      await expect(checkSandboxDaemons()).rejects.toThrow(
        /\(SANDBOX_HOST_DOCKER_SOCKET=.*SANDBOX_ALLOW_ROOTFUL_DAEMON=true/s,
      );
      expect(tcpDaemon.paths()).toContain("/info");
      expect(
        proxyDaemon
          .requests()
          .slice(seen.proxy)
          .map((r) => r.url),
      ).toEqual(["/info"]);
    } finally {
      await tcpDaemon.close();
    }
  });

  // A child on a second daemon is out of the reach of what cleans up after tasks.
  it.each([
    { other: "another daemon's", id: "another-daemon", named: /more than one Docker daemon/ },
    { other: "no", id: undefined, named: /gives no ID/ },
    { other: "an empty", id: "", named: /gives no ID/ },
  ])(
    "fails boot when the proxy's daemon answers with $other ID, whatever else is allowed",
    async ({ id, named }) => {
      proxyDaemonId = id;
      overrideEnv({ ...localDockerEnv(), SANDBOX_ALLOW_ROOTFUL_DAEMON: true });

      const boot = checkSandboxDaemons();

      await expect(boot).rejects.toThrow(named);
      await expect(boot).rejects.toThrow(/\(SANDBOX_HOST_DOCKER_SOCKET=.*Set DOCKER_HOST and/s);
    },
  );

  it("boots over a venv volume it did not create, warning once and naming it", async () => {
    overrideEnv(localDockerEnv());
    venvsVolumeExists = true;
    const lines = captureLogLines("warn");
    try {
      const deps = await bootstrapSandbox(
        serveCore(await serveProcess()),
        await checkSandboxDaemons(),
      );

      expect(deps.sandbox).toBeInstanceOf(LocalDockerSandboxClient);
      expect(lines().filter((line) => "volume" in line)).toEqual([
        expect.objectContaining({
          volume: "cogmo-skills-venvs",
          msg: expect.stringContaining("COGMO_SKILLS_DEPS_VOLUME"),
        }),
      ]);
    } finally {
      venvsVolumeExists = false;
    }
  });

  it("inserts its instance row under the process's own", async () => {
    overrideEnv(localDockerEnv());
    const serveInstanceId = await serveProcess();

    const docker = await checkSandboxDaemons();
    const deps = await bootstrapSandbox(serveCore(serveInstanceId), docker);

    expect(deps.sandbox).toBeInstanceOf(LocalDockerSandboxClient);
    expect(deps.sandboxDocker).toBe(expectDefined(docker, "the checked client"));
    const row = expectDefined((await instances())[0], "instance row");
    expect(deps.sandboxInstanceId).toBe(row.id);
    expect(row.serveInstanceId).toBe(serveInstanceId);
    expect(await processes()).toEqual([serveInstanceId]);
  });

  it("passes rootless daemons without the rootful warning", async () => {
    overrideEnv(localDockerEnv());
    const warn = vi.spyOn(logger, "warn");
    try {
      await checkSandboxDaemons();

      expect(warn.mock.calls.flat()).not.toContainEqual(
        expect.stringContaining("SANDBOX_ALLOW_ROOTFUL_DAEMON"),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it.each([
    {
      rootful: "the task daemon",
      modes: { task: "rootful", proxy: "rootless" },
      named: ["(DOCKER_HOST)"],
    },
    {
      rootful: "the proxy's daemon",
      modes: { task: "rootless", proxy: "rootful" },
      named: ["(SANDBOX_HOST_DOCKER_SOCKET="],
    },
    {
      rootful: "both daemons",
      modes: { task: "rootful", proxy: "rootful" },
      named: ["(DOCKER_HOST)", "(SANDBOX_HOST_DOCKER_SOCKET="],
    },
  ] as const)(
    "passes $rootful rootful under SANDBOX_ALLOW_ROOTFUL_DAEMON, warning once and naming it",
    async ({ modes, named }) => {
      taskDaemonMode = modes.task;
      proxyDaemonMode = modes.proxy;
      overrideEnv({ ...localDockerEnv(), SANDBOX_ALLOW_ROOTFUL_DAEMON: true });
      const warn = vi.spyOn(logger, "warn");
      try {
        await checkSandboxDaemons();

        const warnings = warn.mock.calls.filter((call) =>
          call.some(
            (arg) => typeof arg === "string" && arg.includes("SANDBOX_ALLOW_ROOTFUL_DAEMON"),
          ),
        );
        expect(warnings).toEqual([
          [
            { rootfulDaemons: named.map((setting) => expect.stringContaining(setting)) },
            expect.stringContaining("SANDBOX_ALLOW_ROOTFUL_DAEMON"),
          ],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );

  it("leaves the sandbox off without SANDBOX_RUNTIME, reading no daemon", async () => {
    taskDaemonMode = "rootful";
    proxyDaemonMode = "rootful";
    overrideEnv({ ...localDockerEnv(), SANDBOX_RUNTIME: undefined });
    const seen = requestCounts();

    const docker = await checkSandboxDaemons();
    expect(docker).toBeNull();
    expect(await bootstrapSandbox(serveCore(await serveProcess()), docker)).toEqual(NO_SANDBOX);
    expect(requestCounts()).toEqual(seen);
  });

  it("reconciles an override client against the instance id it was created with", async () => {
    const client = mock<SandboxClient>();
    client.reconcileCrashedInstances.mockResolvedValue({ orphansReaped: 0 });
    overrideEnv(localDockerEnv());
    const seen = requestCounts();
    const opts = { sandboxClientOverride: { client, instanceId: "instance-1" } };

    const docker = await checkSandboxDaemons(opts);
    const deps = await bootstrapSandbox(serveCore(await serveProcess()), docker, opts);

    expect(deps.sandbox).toBe(client);
    expect(deps.sandboxInstanceId).toBe("instance-1");
    expect(client.reconcileCrashedInstances).toHaveBeenCalledWith("instance-1");
    expect(requestCounts()).toEqual(seen);
  });
});

describe("bootstrapCliSandbox", () => {
  const LOCAL_DOCKER = {
    SANDBOX_RUNTIME: "runc",
    SANDBOX_ALLOW_ROOTFUL_DAEMON: false,
  } as const;
  const SPEC: SessionSpec = {
    taskId: "019d0000-0000-7000-8000-000000000001",
    image: "cogmo-skills:test",
    resourceLimits: { cpus: 1, memory_bytes: 512 * 1024 * 1024, pids: 256 },
    expiresAt: new Date(0),
    network: "none",
    dockerSocket: false,
  };

  /** A process's signals: each listener `once` registers, and the codes `exit` was called with. */
  function fakeSignals() {
    const listeners = new Map<string, () => void>();
    const exits: number[] = [];
    return {
      listeners,
      exits,
      signals: {
        once: (signal: string, listener: () => void) => {
          listeners.set(signal, listener);
        },
        exit: (code: number) => {
          exits.push(code);
        },
      },
    };
  }

  function backendBuilding(client: SandboxClient) {
    return vi.fn<(opts: SandboxBackendOptions) => Promise<SandboxClient>>(async () => client);
  }

  it("has no sandbox without SANDBOX_RUNTIME", async () => {
    const createBackend = backendBuilding(mock<SandboxClient>());

    const cli = await bootstrapCliSandbox(core, {
      config: { ...LOCAL_DOCKER, SANDBOX_RUNTIME: undefined },
      createBackend,
      signals: fakeSignals().signals,
    });

    expect(cli.sandbox).toBeNull();
    await cli.close();
    expect(createBackend).not.toHaveBeenCalled();
    expect(await instances()).toEqual([]);
  });

  it("builds nothing and inserts no row until a session first needs the client", async () => {
    const { signals, listeners } = fakeSignals();
    const createBackend = backendBuilding(mock<SandboxClient>());

    const cli = await bootstrapCliSandbox(core, { config: LOCAL_DOCKER, createBackend, signals });
    await cli.close();

    expect(cli.sandbox).not.toBeNull();
    expect(createBackend).not.toHaveBeenCalled();
    expect(await instances()).toEqual([]);
    expect(await processes()).toEqual([]);
    expect(listeners.size).toBe(0);
  });

  it("inserts its own instance row on Local-Docker when first used, closes it on exit, and reconciles nothing", async () => {
    overrideEnv({ SANDBOX_PROXY_SOCKET_DIR: "/sockets" });
    const client = mock<SandboxClient>();
    const session = mock<SandboxSession>();
    client.create.mockResolvedValue(session);
    const createBackend = backendBuilding(client);
    const cli = await bootstrapCliSandbox(core, {
      config: LOCAL_DOCKER,
      createBackend,
      signals: fakeSignals().signals,
    });
    const sandbox = expectDefined(cli.sandbox, "the CLI's sandbox");

    const { signal } = new AbortController();
    await sandbox.ensureImagePresent("cogmo-skills:test", signal);
    expect(await sandbox.create(SPEC)).toBe(session);
    await sandbox.delete(session);

    const [row] = await instances();
    expect(await processes()).toEqual([expect.any(String)]);
    expect(row).toMatchObject({
      pid: process.pid,
      stoppedAt: null,
      serveInstanceId: (await processes())[0],
    });
    expect(createBackend).toHaveBeenCalledTimes(1);
    // No socket proxy or askpass directory: a CLI session mounts no Docker socket.
    expect(createBackend).toHaveBeenCalledWith({
      docker: expect.anything(),
      store: core.sandboxStore,
      runInTx: tx,
      instanceId: expectDefined(row, "instance row").id,
      volumeNameLock: expect.any(InMemoryVolumeNameLock),
      socketDir: "/sockets",
    });
    const [image, passedSignal] = expectDefined(client.ensureImagePresent.mock.calls[0], "pull");
    expect(image).toBe("cogmo-skills:test");
    expect(passedSignal).toBe(signal);
    expect(client.create).toHaveBeenCalledWith(SPEC);
    expect(client.delete).toHaveBeenCalledWith(session);
    expect(client.reconcileCrashedInstances).not.toHaveBeenCalled();

    expect(client.shutdown).not.toHaveBeenCalled();
    await cli.close();
    await cli.close();

    expect(client.shutdown).toHaveBeenCalled();
    const [closed] = await instances();
    expect(closed?.stoppedAt).toBeInstanceOf(Date);
  });

  it.each([
    { signal: "SIGINT", code: 130 },
    { signal: "SIGTERM", code: 143 },
  ])(
    "closes the instance row on $signal before the process exits $code",
    async ({ signal, code }) => {
      const { signals, listeners, exits } = fakeSignals();
      const cli = await bootstrapCliSandbox(core, {
        config: LOCAL_DOCKER,
        createBackend: backendBuilding(mock<SandboxClient>()),
        signals,
      });
      await expectDefined(cli.sandbox, "the CLI's sandbox").ensureImagePresent("cogmo-skills:test");

      expectDefined(listeners.get(signal), `a ${signal} listener`)();

      await vi.waitFor(() => expect(exits).toEqual([code]));
      const [closed] = await instances();
      expect(closed?.stoppedAt).toBeInstanceOf(Date);
    },
  );

  it("holds a signal during the command's close until the row is closed, closing it once", async () => {
    const { signals, listeners, exits } = fakeSignals();
    const sandboxStore = new DrizzleSandboxStore();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const closeInstance = vi.spyOn(sandboxStore, "closeInstance");
    closeInstance.mockImplementation(async (trx, id) => {
      await gate;
      await DrizzleSandboxStore.prototype.closeInstance.call(sandboxStore, trx, id);
    });
    const cli = await bootstrapCliSandbox(
      { ...core, sandboxStore },
      { config: LOCAL_DOCKER, createBackend: backendBuilding(mock<SandboxClient>()), signals },
    );
    await expectDefined(cli.sandbox, "the CLI's sandbox").ensureImagePresent("cogmo-skills:test");

    const closing = cli.close();
    expectDefined(listeners.get("SIGTERM"), "a SIGTERM listener")();
    // Let the signal's close run as far as it can while the command's holds the transaction.
    await new Promise((resolve) => setImmediate(resolve));

    expect(exits).toEqual([]);
    release();
    await closing;
    await vi.waitFor(() => expect(exits).toEqual([143]));
    const [closed] = await instances();
    expect(closed?.stoppedAt).toBeInstanceOf(Date);
    expect(closeInstance).toHaveBeenCalledTimes(1);
  });

  it("closes the row of a client that did not build, and a retry inserts its own for the same process", async () => {
    const createBackend = vi
      .fn<(opts: SandboxBackendOptions) => Promise<SandboxClient>>()
      .mockRejectedValueOnce(
        new Error("The sandbox requires Docker runtime 'runc' to be registered"),
      )
      .mockResolvedValue(mock<SandboxClient>());
    const cli = await bootstrapCliSandbox(core, {
      config: LOCAL_DOCKER,
      createBackend,
      signals: fakeSignals().signals,
    });
    const sandbox = expectDefined(cli.sandbox, "the CLI's sandbox");

    await expect(sandbox.create(SPEC)).rejects.toThrow("requires Docker runtime");
    const [failed] = await instances();
    expect(failed?.stoppedAt).toBeInstanceOf(Date);

    await sandbox.create(SPEC);
    const open = (await instances()).filter((i) => i.stoppedAt === null);
    expect(open).toHaveLength(1);
    const ids = await processes();
    expect(ids).toHaveLength(1);
    expect((await instances()).map((i) => i.serveInstanceId)).toEqual([ids[0], ids[0]]);
    expect(createBackend).toHaveBeenCalledTimes(2);
  });

  it.each<{ name: string; mode: DaemonMode; error: RegExp }>([
    // A rootful daemon is refused, naming the flag that allows one.
    { name: "rootful", mode: "rootful", error: /SANDBOX_ALLOW_ROOTFUL_DAEMON=true/ },
    { name: "unreadable", mode: "unreadable", error: /\(DOCKER_HOST\).*daemon error/s },
    {
      name: "malformed",
      mode: { malformed: "name=rootless" },
      error: /\(DOCKER_HOST\).*SecurityOptions/s,
    },
  ])(
    "builds no client and inserts no instance row when the daemon is $name",
    async ({ mode, error }) => {
      taskDaemonMode = mode;
      const createBackend = backendBuilding(mock<SandboxClient>());
      const cli = await bootstrapCliSandbox(core, {
        config: LOCAL_DOCKER,
        createBackend,
        signals: fakeSignals().signals,
      });

      await expect(expectDefined(cli.sandbox, "the CLI's sandbox").create(SPEC)).rejects.toThrow(
        error,
      );
      expect(createBackend).not.toHaveBeenCalled();
      expect(await instances()).toEqual([]);
      await cli.close();
    },
  );

  it("builds on a rootful daemon under SANDBOX_ALLOW_ROOTFUL_DAEMON, and warns", async () => {
    taskDaemonMode = "rootful";
    const warn = vi.spyOn(logger, "warn");
    try {
      const createBackend = backendBuilding(mock<SandboxClient>());
      const cli = await bootstrapCliSandbox(core, {
        config: { ...LOCAL_DOCKER, SANDBOX_ALLOW_ROOTFUL_DAEMON: true },
        createBackend,
        signals: fakeSignals().signals,
      });

      await expectDefined(cli.sandbox, "the CLI's sandbox").ensureImagePresent("cogmo-skills:test");

      expect(createBackend).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        { rootfulDaemons: [expect.stringContaining("(DOCKER_HOST)")] },
        expect.stringContaining("SANDBOX_ALLOW_ROOTFUL_DAEMON"),
      );
      await cli.close();
    } finally {
      warn.mockRestore();
    }
  });

  it("logs an instance row it cannot close by its SQLSTATE, and resolves", async () => {
    const lines = captureLogLines("warn");
    const sandboxStore = new DrizzleSandboxStore();
    vi.spyOn(sandboxStore, "closeInstance").mockRejectedValue(
      failedStatement(["PLANTED-TEXT"], "57P01"),
    );
    const cli = await bootstrapCliSandbox(
      { ...core, sandboxStore },
      {
        config: LOCAL_DOCKER,
        createBackend: backendBuilding(mock<SandboxClient>()),
        signals: fakeSignals().signals,
      },
    );
    await expectDefined(cli.sandbox, "the CLI's sandbox").ensureImagePresent("cogmo-skills:test");

    await expect(cli.close()).resolves.toBeUndefined();

    const [row] = await instances();
    expect(lines()).toContainEqual(
      expect.objectContaining({
        msg: "cli sandbox: instance row not closed",
        instanceId: expectDefined(row, "instance row").id,
        err: expect.objectContaining({ name: "DrizzleQueryError", code: "57P01" }),
      }),
    );
    expect(JSON.stringify(lines())).not.toContain("PLANTED-TEXT");
  });

  /** A client whose create waits for `start`, so a session can still be starting when the command closes. */
  function startingClient() {
    const client = mock<SandboxClient>();
    const session = mock<SandboxSession>();
    let start: () => void = () => {};
    client.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          start = () => resolve(session);
        }),
    );
    return { client, session, start: () => start() };
  }

  it("close waits for a session still starting until its caller deletes it", async () => {
    const { client, session, start } = startingClient();
    const cli = await bootstrapCliSandbox(core, {
      config: LOCAL_DOCKER,
      createBackend: backendBuilding(client),
      signals: fakeSignals().signals,
    });
    const sandbox = expectDefined(cli.sandbox, "the CLI's sandbox");
    // The caller's create-then-delete, as the lockfile compile runs it after
    // its approve stopped waiting.
    const owner = (async () => {
      const started = await sandbox.create(SPEC);
      await sandbox.delete(started);
    })();
    await vi.waitFor(() => expect(client.create).toHaveBeenCalled());

    let closed = false;
    const closing = cli.close().then(() => {
      closed = true;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    // Started, then held in its delete: close still waits.
    let finishDelete: () => void = () => {};
    client.delete.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          finishDelete = resolve;
        }),
    );
    start();
    await vi.waitFor(() => expect(client.delete).toHaveBeenCalledWith(session));
    await new Promise((resolve) => setImmediate(resolve));
    expect(closed).toBe(false);

    finishDelete();
    await owner;
    await closing;
    const rows = await instances();
    expect(rows.every((row) => row.stoppedAt instanceof Date)).toBe(true);
  });

  it("close gives up on a session not deleted within its 30 s grace", async () => {
    const { client } = startingClient();
    const cli = await bootstrapCliSandbox(core, {
      config: LOCAL_DOCKER,
      createBackend: backendBuilding(client),
      signals: fakeSignals().signals,
    });
    void expectDefined(cli.sandbox, "the CLI's sandbox").create(SPEC);
    await vi.waitFor(() => expect(client.create).toHaveBeenCalled());

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let closed = false;
      const closing = cli.close().then(() => {
        closed = true;
      });
      await vi.advanceTimersByTimeAsync(29_999);
      expect(closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await closing;
      expect(closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
