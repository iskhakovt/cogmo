import { once } from "node:events";
import { access, chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import * as net from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { expectDefined } from "../test/assertions.js";
import { spyOnServers } from "../test/listening-servers.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import type { DockerContainer, DockerFacade } from "./docker-facade.js";
import { egressInstanceDir, listEgressSocketInstances } from "./egress-sockets.js";
import type { SessionSpec } from "./index.js";
import { DrizzleSandboxStore } from "./store/index.js";
import { LocalDockerSandboxClient } from "./supervisor.js";
import { InMemoryVolumeNameLock } from "./volume-name-lock.js";

/**
 * A session's egress socket over its container's lifecycle, one test per
 * transition and failure of design/skills-egress.md → Egress proxy → Session socket.
 * `egress-sockets.test.ts` covers the acceptor itself.
 */

const TASK_ID = "019d0000-0000-7000-8000-0000000000c1";
/** The task id as its socket is named. */
const SHORT_TASK = "03fs4dt8bo4zg00t49neeon29";
const DOCKER_ID = "docker-egress";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSandboxStore;
let socketDir: string;
let target: net.Server;
let instanceId: string;
let docker: ReturnType<typeof mock<DockerFacade>>;
let container: ReturnType<typeof mock<DockerContainer>>;
let sandbox: LocalDockerSandboxClient;
/** Whether the socket answered, at each step the daemon was asked for. */
let served: Array<[step: string, answered: boolean]>;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
});

afterAll(async () => {
  await close();
});

beforeEach(async () => {
  // Not under `tmpdir()`: the socket's path has to fit a Unix address.
  socketDir = await mkdtemp("/tmp/cogmo-eg-");
  target = net.createServer((socket) => {
    socket.on("error", () => undefined);
    socket.end("target");
  });
  target.listen(join(socketDir, "target.sock"));
  await once(target, "listening");
  instanceId = (await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }))).id;

  served = [];
  const step = (name: string) => async (): Promise<void> => {
    served.push([name, await answers()]);
  };
  container = mock<DockerContainer>();
  Object.defineProperty(container, "id", { value: DOCKER_ID, configurable: true });
  container.start.mockImplementation(step("start"));
  container.remove.mockImplementation(step("remove"));
  container.inspect.mockResolvedValue({ State: { Status: "running" }, HostConfig: {} });
  docker = mock<DockerFacade>();
  docker.info.mockResolvedValue({ Runtimes: { runc: { path: "runc" } } });
  docker.listContainers.mockResolvedValue([]);
  docker.listNetworks.mockResolvedValue([]);
  docker.listVolumes.mockResolvedValue({ Volumes: [] });
  docker.getContainer.mockReturnValue(container);
  docker.createContainer.mockImplementation(async () => {
    await step("create")();
    return container;
  });
  sandbox = await client(tx);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await sandbox.shutdown();
  target.close();
  await rm(socketDir, { recursive: true, force: true });
  await truncateAll(db);
});

function client(runInTx: Transactor): Promise<LocalDockerSandboxClient> {
  return LocalDockerSandboxClient.create({
    docker,
    store,
    runInTx,
    instanceId,
    volumeNameLock: new InMemoryVolumeNameLock(),
    socketDir,
  });
}

function spec(overrides: Partial<SessionSpec> = {}): SessionSpec {
  return {
    taskId: TASK_ID,
    image: "alpine",
    resourceLimits: { cpus: 0.5, memory_bytes: 256 * 1024 * 1024, pids: 64 },
    expiresAt: new Date(Date.now() + 60_000),
    network: "none",
    dockerSocket: false,
    egressSocket: {
      targetPath: join(socketDir, "target.sock"),
      caBundlePath: join(socketDir, "ca.pem"),
    },
    ...overrides,
  };
}

function socketPath(): string {
  return join(egressInstanceDir(socketDir, instanceId), SHORT_TASK);
}

/** Whether a connection to the session's socket reaches the target. */
async function answers(): Promise<boolean> {
  const socket = net.connect(socketPath());
  let answer = "";
  socket.on("data", (chunk) => {
    answer += String(chunk);
  });
  await new Promise<void>((resolve) => {
    socket.on("error", () => undefined);
    socket.on("close", () => resolve());
  });
  return answer === "target";
}

/** Puts a directory where the session's socket is, which its removal refuses. */
async function blockRemoval(): Promise<void> {
  await rm(socketPath());
  await mkdir(socketPath());
}

async function expectRemoved(): Promise<void> {
  await expect(access(socketPath())).rejects.toThrow("ENOENT");
}

async function rowStatus(): Promise<string | undefined> {
  return (await tx((trx) => store.getContainerByDockerId(trx, DOCKER_ID)))?.status;
}

describe("create", () => {
  it("has the socket listening before the container is created, and mounts it and the CA bundle read-only", async () => {
    await sandbox.create(spec());

    expect(served).toEqual([
      ["create", true],
      ["start", true],
    ]);
    const created = expectDefined(docker.createContainer.mock.calls[0]?.[0], "the create");
    expect(created.HostConfig?.Mounts).toEqual([
      {
        Type: "bind",
        Source: socketPath(),
        Target: "/run/cogmo/egress.sock",
        ReadOnly: true,
      },
      {
        Type: "bind",
        Source: join(socketDir, "ca.pem"),
        Target: "/run/cogmo/egress-ca.pem",
        ReadOnly: true,
      },
    ]);
    expect(created.HostConfig?.NetworkMode).toBe("none");
  });

  it("makes no socket, mount or directory for a session that asks for none", async () => {
    const { egressSocket: _, ...plain } = spec();
    await sandbox.create(plain);

    expect(docker.createContainer.mock.calls[0]?.[0].HostConfig?.Mounts).toEqual([]);
    expect(await readdir(socketDir)).toEqual(["target.sock"]);
  });

  it("refuses the socket beside a network", async () => {
    await expect(sandbox.create(spec({ network: "bridge" }))).rejects.toThrow("beside a network");
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("refuses the socket beside the Docker API, whose containers may have a network", async () => {
    await expect(sandbox.create(spec({ dockerSocket: true }))).rejects.toThrow(
      "beside the Docker API",
    );
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("creates what it checked, whatever its caller does to the spec meanwhile", async () => {
    const asked = spec();
    const creating = sandbox.create(asked);
    asked.network = "bridge";
    asked.taskId = "019d0000-0000-7000-8000-0000000000c2";
    await creating;

    const created = expectDefined(docker.createContainer.mock.calls[0]?.[0], "the create");
    expect(created.HostConfig?.NetworkMode).toBe("none");
    expect((await tx((trx) => store.listContainersForTask(trx, TASK_ID))).length).toBe(1);
  });

  it("refuses the socket when the client has no socket directory", async () => {
    const without = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId,
      volumeNameLock: new InMemoryVolumeNameLock(),
    });

    await expect(without.create(spec())).rejects.toThrow("no socket directory");
    expect(docker.createContainer).not.toHaveBeenCalled();
  });

  it("creates no container when the socket cannot be bound", async () => {
    await mkdir(socketPath(), { recursive: true });

    await expect(sandbox.create(spec())).rejects.toThrow();
    expect(docker.createContainer).not.toHaveBeenCalled();
    await rm(socketPath(), { recursive: true });
  });

  it("removes the socket when the daemon refuses the create", async () => {
    docker.createContainer.mockRejectedValue(new Error("no such image"));

    await expect(sandbox.create(spec())).rejects.toThrow("no such image");
    await expectRemoved();
  });

  it("removes the socket after the container when the start fails", async () => {
    container.start.mockRejectedValue(new Error("boom"));

    await expect(sandbox.create(spec())).rejects.toThrow("boom");
    expect(served).toEqual([
      ["create", true],
      ["remove", true],
    ]);
    await expectRemoved();
  });

  it("removes the socket after the container when the row insert fails", async () => {
    const failing = await client(async () => {
      throw new Error("insert failed");
    });

    await expect(failing.create(spec())).rejects.toThrow("insert failed");
    expect(served.at(-1)).toEqual(["remove", true]);
    await expectRemoved();
  });

  it("rejects with the daemon's error when the socket cannot be removed either", async () => {
    docker.createContainer.mockImplementation(async () => {
      await blockRemoval();
      throw new Error("no such image");
    });

    await expect(sandbox.create(spec())).rejects.toThrow("no such image");
  });

  it("removes the container and rejects when the acceptor ends meanwhile", async () => {
    const servers = spyOnServers();
    container.start.mockImplementation(async () => {
      servers()[0]?.close();
    });

    await expect(sandbox.create(spec())).rejects.toThrow("lost its egress socket");
    expect(container.remove).toHaveBeenCalled();
    expect(await rowStatus()).toBe("reaped");
    await expectRemoved();
  });
});

describe("teardown", () => {
  it("removes the socket after the container", async () => {
    const session = await sandbox.create(spec());

    await sandbox.delete(session);

    expect(served.at(-1)).toEqual(["remove", true]);
    await expectRemoved();
  });

  it("removes the socket through a resumed handle", async () => {
    const { state } = await sandbox.create(spec());

    await sandbox.delete(await sandbox.resume(state));

    expect(served.at(-1)).toEqual(["remove", true]);
    await expectRemoved();
  });

  it("removes the socket of a container the daemon refuses to remove, and rejects", async () => {
    const session = await sandbox.create(spec());
    container.remove.mockRejectedValue(Object.assign(new Error("busy"), { statusCode: 500 }));

    await expect(sandbox.delete(session)).rejects.toThrow("busy");
    await expectRemoved();
  });

  it("reaps the container when the socket cannot be removed", async () => {
    const session = await sandbox.create(spec());
    await blockRemoval();

    await sandbox.delete(session);

    expect(await rowStatus()).toBe("reaped");
  });

  it("leaves the socket of a session created for the task meanwhile", async () => {
    const session = await sandbox.create(spec());
    // Holds the first delete until the second has finished and a new session is made.
    const second = Promise.withResolvers<void>();
    const checks = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce()
      .mockImplementation(() => second.promise);
    const slow = sandbox.deleteByTaskId(TASK_ID, { runInTx: tx, check: checks });
    await vi.waitFor(() => expect(checks.mock.calls.length).toBeGreaterThan(1));
    await sandbox.delete(session);
    Object.defineProperty(container, "id", { value: "docker-egress-2" });
    await sandbox.create(spec());

    second.resolve();
    await slow;

    expect(await answers()).toBe(true);
  });

  it("leaves the socket serving when its caller lost the task", async () => {
    await sandbox.create(spec());
    const check = vi.fn(async () => {
      throw new Error("lost the task");
    });

    await expect(sandbox.deleteByTaskId(TASK_ID, { runInTx: tx, check })).rejects.toThrow(
      "lost the task",
    );
    expect(await answers()).toBe(true);
  });

  // Root passes the mode that keeps the file from being removed.
  it.skipIf(process.getuid?.() === 0)(
    "of the client finishes when the instance's directory cannot be removed",
    async () => {
      await sandbox.create(spec());
      await chmod(join(socketDir, "egress"), 0o500);
      try {
        await expect(sandbox.shutdown()).resolves.toBeUndefined();
      } finally {
        await chmod(join(socketDir, "egress"), 0o700);
      }
    },
  );

  it("of the client removes every socket with the instance's directory", async () => {
    await sandbox.create(spec());

    await sandbox.shutdown();

    expect(await readdir(join(socketDir, "egress"))).toEqual([]);
    // A shutdown is no loss: its containers are the caller's to remove.
    expect(container.remove).not.toHaveBeenCalled();
  });
});

describe("a live session whose acceptor ends", () => {
  it("is torn down", async () => {
    const servers = spyOnServers();
    await sandbox.create(spec());

    servers()[0]?.close();

    await vi.waitFor(async () => expect(await rowStatus()).toBe("reaped"));
    expect(container.remove).toHaveBeenCalled();
  });
});

describe("reconcileCrashedInstances", () => {
  it("removes a crashed instance's sockets once it has closed its row, and not its own", async () => {
    const crashed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    await mkdir(egressInstanceDir(socketDir, crashed.id), { recursive: true });
    await sandbox.create(spec());

    await sandbox.reconcileCrashedInstances(instanceId);

    expect(await listEgressSocketInstances(socketDir)).toEqual([instanceId]);
    expect(await answers()).toBe(true);
  });

  // Root passes the mode that keeps the file from being removed.
  it.skipIf(process.getuid?.() === 0)(
    "finishes when a crashed instance's sockets cannot be removed",
    async () => {
      const crashed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
      const dir = egressInstanceDir(socketDir, crashed.id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "task.sock"), "");
      await chmod(dir, 0o500);
      try {
        await expect(sandbox.reconcileCrashedInstances(instanceId)).resolves.toEqual({
          orphansReaped: 0,
        });
        expect(await readdir(dir)).toEqual(["task.sock"]);
      } finally {
        await chmod(dir, 0o700);
      }
    },
  );
});
