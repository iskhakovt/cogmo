import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Writable } from "node:stream";
import type { ContainerInfo } from "dockerode";
import { sql } from "drizzle-orm";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock, mockDeep } from "vitest-mock-extended";
import type { Database, Transactor } from "../db/index.js";
import { expectDefined } from "../test/assertions.js";
import { requestOverSocket } from "../test/fake-docker-daemon.js";
import { fakeAbortSignalTimeout, hungDaemonCall } from "../test/hung-daemon-call.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import type {
  ContainerInspect,
  DockerContainer,
  DockerFacade,
  DockerImage,
  ExecInspect,
} from "./docker-facade.js";
import type { ExecOutcome } from "./exec-state.js";
import type { SessionSpec } from "./index.js";
import { LABEL_INSTANCE, LABEL_MANAGED } from "./labels.js";
import {
  type ChildContainers,
  CogmoSocketProxy,
  type ContainerRows,
  type TaskNetworks,
  type TaskVolumes,
} from "./proxy/index.js";
import type { TaskAnchor, TaskScope } from "./proxy/types.js";
import { runReap } from "./reaper.js";
import { DrizzleSandboxStore } from "./store/index.js";
import { LocalDockerSandboxClient } from "./supervisor.js";
import type { ResourceLimits } from "./types.js";
import { InMemoryVolumeNameLock, type VolumeNameLock } from "./volume-name-lock.js";

/**
 * Build a typed `ContainerInfo` stub via `mock<T>()` from vitest-mock-extended,
 * then pin the fields reconcile reads. No `as unknown as` cast required —
 * the mock proxy auto-fills the rest of the dockerode-library bookkeeping
 * we never touch.
 */
function containerInfoStub(id: string, labels: Record<string, string>): ContainerInfo {
  const stub = mock<ContainerInfo>();
  Object.defineProperty(stub, "Id", { value: id, configurable: true });
  Object.defineProperty(stub, "Labels", { value: labels, configurable: true });
  return stub;
}

const RESOURCE_LIMITS: ResourceLimits = {
  cpus: 0.5,
  memory_bytes: 256 * 1024 * 1024,
  pids: 64,
};

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSandboxStore;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

interface DockerMount {
  Type: "volume" | "bind";
  Source: string;
  Target: string;
}

interface DockerCreateCallArgs {
  Image: string;
  User?: string;
  HostConfig?: {
    Binds?: string[];
    Mounts?: DockerMount[];
    Runtime?: string;
    CgroupParent?: string;
    NanoCpus?: number;
    Memory?: number;
    PidsLimit?: number;
    NetworkMode?: string;
    SecurityOpt?: string[];
    CapAdd?: string[];
    CapDrop?: string[];
    ReadonlyRootfs?: boolean;
    Tmpfs?: Record<string, string>;
    ShmSize?: number;
    IpcMode?: string;
    // StorageOpt is Docker's per-container disk quota knob (only honored by
    // some storage drivers). Tracked here so a test can assert the supervisor
    // never sets it.
    StorageOpt?: Record<string, string>;
  };
}

/**
 * Stateful dockerode stub — drives `createTaskContainer` AND records the
 * `createContainer` arg list so tests can assert on the spec the supervisor
 * built. Uses `mock<DockerFacade>()` + `mock<DockerContainer>()` so each
 * method on the surface is auto-mocked; the few we care about get explicit
 * `mockImplementation`s for call-tracking and stateful behaviour.
 */
function fakeDocker(opts: { dockerId: string; failStart?: boolean } = { dockerId: "docker-abc" }): {
  docker: ReturnType<typeof mock<DockerFacade>>;
  container: ReturnType<typeof mock<DockerContainer>>;
  calls: { create: DockerCreateCallArgs[]; start: number; remove: number };
} {
  const calls: { create: DockerCreateCallArgs[]; start: number; remove: number } = {
    create: [],
    start: 0,
    remove: 0,
  };
  const container = mock<DockerContainer>();
  // mock<>() leaves `readonly id` as an auto-mock; pin it to the requested
  // docker id so assertions on `state.dockerId` work without further setup.
  Object.defineProperty(container, "id", { value: opts.dockerId, configurable: true });
  container.start.mockImplementation(async () => {
    calls.start += 1;
    if (opts.failStart) throw new Error("boom");
  });
  container.remove.mockImplementation(async () => {
    calls.remove += 1;
  });
  container.inspect.mockResolvedValue({ State: { Status: "running" }, HostConfig: {} });

  const docker = mock<DockerFacade>();
  docker.info.mockResolvedValue({ Runtimes: { runc: { path: "runc" } } });
  docker.listContainers.mockResolvedValue([]);
  docker.listNetworks.mockResolvedValue([]);
  docker.listVolumes.mockResolvedValue({ Volumes: [] });
  docker.createContainer.mockImplementation(async (spec): Promise<DockerContainer> => {
    calls.create.push(spec as DockerCreateCallArgs);
    return container;
  });
  docker.getContainer.mockReturnValue(container);
  return { docker, container, calls };
}

/**
 * `mockDeep<DockerFacade>()` with the always-needed defaults populated.
 * `mockDeep` (not `mock`) so nested objects like `modem` auto-mock too —
 * plain `mock<T>()` returns `undefined` for nested object properties.
 */
function mockDockerFacade(): {
  docker: ReturnType<typeof mockDeep<DockerFacade>>;
  container: ReturnType<typeof mock<DockerContainer>>;
} {
  const docker = mockDeep<DockerFacade>();
  docker.info.mockResolvedValue({ Runtimes: { runc: { path: "runc" } } });
  docker.listContainers.mockResolvedValue([]);
  docker.listNetworks.mockResolvedValue([]);
  docker.listVolumes.mockResolvedValue({ Volumes: [] });
  const container = mock<DockerContainer>();
  container.inspect.mockResolvedValue({ State: { Status: "running" }, HostConfig: {} });
  docker.getContainer.mockReturnValue(container);
  return { docker, container };
}

/**
 * `container.exec` for a stubbed container: the kill exec a teardown runs
 * ends at once, and every other exec is `exec`.
 */
function stubContainerExec<E>(exec: E) {
  return vi.fn(async (opts: { Cmd: string[] }) => {
    if (!opts.Cmd.includes("cogmo-exec-kill")) return exec;
    const ended = new PassThrough();
    ended.end();
    return { start: vi.fn(async () => ended), inspect: vi.fn() };
  });
}

/** Stub proxy that records register, anchor, unregister and release calls. */
function fakeProxy(): {
  proxy: CogmoSocketProxy;
  registers: TaskScope[];
  anchors: Array<{ taskId: string; socketPath: string; anchor: TaskAnchor }>;
  unregisters: string[];
  /** The registrations failed creates released, each by the path its register answered. */
  releases: Array<{ taskId: string; socketPath: string }>;
  socketDirAt: (taskId: string) => string;
} {
  const registers: TaskScope[] = [];
  const anchors: Array<{ taskId: string; socketPath: string; anchor: TaskAnchor }> = [];
  const unregisters: string[] = [];
  const releases: Array<{ taskId: string; socketPath: string }> = [];
  const proxy = {
    registerTask: vi.fn(async (scope: TaskScope) => {
      registers.push(scope);
      return `/var/lib/cogmo/sockets/${scope.taskId}.sock`;
    }),
    anchorTask: vi.fn((taskId: string, socketPath: string, anchor: TaskAnchor) => {
      anchors.push({ taskId, socketPath, anchor });
      return ok(undefined);
    }),
    unregisterTask: vi.fn(async (taskId: string) => {
      unregisters.push(taskId);
    }),
    releaseTask: vi.fn(async (taskId: string, socketPath: string) => {
      releases.push({ taskId, socketPath });
    }),
    close: vi.fn(async () => {}),
  } as unknown as CogmoSocketProxy;
  return {
    proxy,
    registers,
    anchors,
    unregisters,
    releases,
    socketDirAt: (taskId) => `/var/lib/cogmo/sockets/${taskId}.sock`,
  };
}

describe("LocalDockerSandboxClient — proxy wiring", () => {
  it("registers the proxy with no anchor, then anchors it to the task container", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-task-xyz" });
    const { proxy, registers, anchors } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    const taskId = "019d0000-0000-7000-8000-000000000aaa";
    const handle = await sandbox.create({
      taskId,
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-1" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    expect(handle.state.dockerId).toBe("docker-task-xyz");

    // One register before the create, with no anchor; one anchor update once the row exists.
    expect(registers).toHaveLength(1);
    const reg0 = expectDefined(registers[0], "the register");
    expect(reg0.anchor).toBeNull();
    // The anchor names the registration the register answered for.
    expect(anchors).toEqual([
      {
        taskId,
        socketPath: `/var/lib/cogmo/sockets/${taskId}.sock`,
        anchor: { rowId: handle.state.containerRowId, dockerId: "docker-task-xyz" },
      },
    ]);

    // Cgroup parent: the scope carries the task's slice name; the proxy
    // injects it as CgroupParent on every child create so siblings land in
    // the same subtree.
    const expectedSlice = "cogmo-task-019d0000000070008000000000000aaa.slice";
    expect(reg0.cgroupParent).toBe(expectedSlice);

    // Container created with the proxy socket bind-mounted at
    // /var/run/docker.sock, as a mount, which the daemon refuses when its
    // source is gone rather than creating a directory there.
    expect(calls.create).toHaveLength(1);
    const create0 = expectDefined(calls.create[0], "first create call");
    const binds = create0.HostConfig?.Binds ?? [];
    expect(binds).toContain("/tmp/wt:/workspace");
    expect(binds.find((b) => b.includes("/var/run/docker.sock"))).toBeUndefined();
    expect(create0.HostConfig?.Mounts).toContainEqual({
      Type: "bind",
      Source: "/var/lib/cogmo/sockets/019d0000-0000-7000-8000-000000000aaa.sock",
      Target: "/var/run/docker.sock",
    });
    // Task container itself pinned to the slice — Docker creates the
    // slice on demand and aborts here if systemd refuses (e.g. on a
    // non-systemd host).
    expect(create0.HostConfig?.CgroupParent).toBe(expectedSlice);
    // It runs under runc, which its row records.
    expect(create0.HostConfig?.Runtime).toBe("runc");
    expect(await tx((trx) => store.getContainer(trx, handle.state.containerRowId))).toMatchObject({
      runtime: "runc",
    });
  });

  it.each([
    {
      kind: "coding task",
      spec: {
        worktree: { hostPath: "/tmp/wt" },
        homeVolume: { volumeName: "vol-task" },
        network: "bridge",
        dockerSocket: true,
      },
    },
    {
      kind: "skills worker",
      spec: {
        dependencyCache: { volume: "cogmo-skills-venvs", readOnly: true },
        network: "bridge",
        dockerSocket: false,
      },
    },
    { kind: "one-shot", spec: { network: "none", dockerSocket: false } },
    {
      kind: "salvage",
      spec: {
        worktree: { hostPath: "/tmp/wt" },
        network: "bridge",
        dockerSocket: false,
      },
    },
  ] satisfies ReadonlyArray<{
    kind: string;
    spec: Omit<SessionSpec, "taskId" | "image" | "resourceLimits" | "expiresAt">;
  }>)("creates a $kind session with no-new-privileges and CapDrop ALL", async ({ spec }) => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-hardened" });
    const { proxy } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await sandbox.create({
      ...spec,
      taskId: "019d0000-0000-7000-8000-0000000000d9",
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
    });

    const hostConfig = expectDefined(calls.create[0], "first create call").HostConfig;
    expect(hostConfig?.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(hostConfig?.CapDrop).toEqual(["ALL"]);
    expect(hostConfig?.CapAdd).toBeUndefined();
    expect(hostConfig?.ReadonlyRootfs).toBeUndefined();
    expect(calls.create[0]?.User).toBeUndefined();
  });

  describe("a session with a read-only root", () => {
    const READ_ONLY_SPEC = {
      taskId: "019d0000-0000-7000-8000-0000000000da",
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "none",
      dockerSocket: false,
      user: { uid: 0, gid: 0, capabilities: ["SETUID", "KILL"] },
      readOnlyRoot: {
        tmpfs: [{ path: "/tmp", sizeBytes: 4096, uid: 0, mode: 0o1777 }],
        execGroups: { path: "/run/cogmo-exec", sizeBytes: 8192, uid: 0, mode: 0o700 },
        shmSizeBytes: 16384,
      },
    } satisfies SessionSpec;

    async function clientOver(docker: DockerFacade): Promise<LocalDockerSandboxClient> {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      return LocalDockerSandboxClient.create({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker,
        store,
        runInTx: tx,
        instanceId: inst.id,
      });
    }

    it("is created with its mounts, its user and a private IPC namespace", async () => {
      const { docker, calls } = fakeDocker({ dockerId: "docker-ro" });
      await (await clientOver(docker)).create(READ_ONLY_SPEC);

      const created = expectDefined(calls.create[0], "first create call");
      expect(created.User).toBe("0:0");
      expect(created.HostConfig).toMatchObject({
        ReadonlyRootfs: true,
        Tmpfs: {
          "/tmp": "rw,exec,nosuid,nodev,size=4096,uid=0,mode=1777",
          "/run/cogmo-exec": "rw,noexec,nosuid,nodev,size=8192,uid=0,mode=700",
        },
        ShmSize: 16384,
        IpcMode: "private",
        CapDrop: ["ALL"],
        CapAdd: ["SETUID", "KILL"],
        SecurityOpt: ["no-new-privileges"],
      });
    });

    it("fails when the daemon refuses it, and tries nothing else", async () => {
      const { docker } = fakeDocker({ dockerId: "docker-refused" });
      const createContainer = vi.fn(async () => {
        throw new Error("read-only root refused");
      });
      const sandbox = await clientOver({ ...docker, createContainer });
      await expect(sandbox.create(READ_ONLY_SPEC)).rejects.toThrow("read-only root refused");
      expect(createContainer).toHaveBeenCalledOnce();
    });

    it("records its execs' groups where no task can write, once found again too", async () => {
      const { docker } = fakeDocker({ dockerId: "docker-groups" });
      const commands: string[][] = [];
      const container = {
        ...docker.getContainer("docker-groups"),
        id: "docker-groups",
        inspect: vi.fn(async () => ({
          State: { Status: "running" },
          HostConfig: { Tmpfs: { "/run/cogmo-exec": "rw" } },
        })),
        exec: vi.fn(async ({ Cmd }: { Cmd?: string[] }) => {
          commands.push(Cmd ?? []);
          throw new Error("no exec");
        }),
      };
      const sandbox = await clientOver({ ...docker, getContainer: () => container });
      const created = await sandbox.create(READ_ONLY_SPEC);
      const found = await sandbox.tryResumeByTaskId(READ_ONLY_SPEC.taskId);
      const resumed = await sandbox.resume(created.state);
      for (const session of [created, expectDefined(found, "the live session"), resumed]) {
        await expect(session.exec(["true"])).rejects.toThrow("no exec");
      }
      expect(commands.map((cmd) => cmd[3])).toEqual(
        Array(3).fill(expect.stringMatching(/^\/run\/cogmo-exec\/cogmo-exec-[0-9a-f-]+\.pid$/)),
      );
    });
  });

  it("caps the container's CPUs, memory and pids, and sets no disk quota", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-caps" });
    const { proxy } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-0000000000d1",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-caps" },
      image: "alpine",
      resourceLimits: {
        cpus: 1,
        memory_bytes: 256 * 1024 * 1024,
        pids: 64,
      },
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    const create0 = expectDefined(calls.create[0], "first create call");
    expect(create0.HostConfig?.NanoCpus).toBe(1_000_000_000);
    expect(create0.HostConfig?.Memory).toBe(256 * 1024 * 1024);
    expect(create0.HostConfig?.PidsLimit).toBe(64);
    // Docker's nearest field, which only some storage drivers honor.
    expect(create0.HostConfig?.StorageOpt).toBeUndefined();
  });

  it.each([true, false])(
    "mounts dependencyCache at /skill-venvs, read-only %s, labelling a volume it creates",
    async (readOnly) => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const { docker, calls } = fakeDocker({ dockerId: "docker-vol" });
      const { proxy } = fakeProxy();
      const sandbox = await LocalDockerSandboxClient.create({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker,
        store,
        runInTx: tx,
        instanceId: inst.id,
        proxy,
      });
      await sandbox.create({
        taskId: "019d0000-0000-7000-8000-0000000000d2",
        image: "alpine",
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "bridge",
        dockerSocket: false,
        dependencyCache: { volume: "cogmo-skills-venvs", readOnly },
      });
      const withVolume = expectDefined(calls.create[0], "first create call");
      expect(withVolume.HostConfig?.Mounts).toEqual([
        expect.objectContaining({
          Type: "volume",
          Source: "cogmo-skills-venvs",
          Target: "/skill-venvs",
          ReadOnly: readOnly,
          // No lineage label, which would have the reaper remove the volume.
          VolumeOptions: expect.objectContaining({
            Labels: { "cogmo.skills_venvs": "read-only" },
          }),
        }),
      ]);
    },
  );

  it("omits the /skill-venvs mount when dependencyCache is absent", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-novol" });
    const { proxy } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-0000000000d3",
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    const without = expectDefined(calls.create[0], "first create call");
    const targets = (without.HostConfig?.Mounts ?? []).map((m) => m.Target);
    expect(targets).not.toContain("/skill-venvs");
  });

  it.each(["none", "bridge"] as const)(
    "creates a %s session with that NetworkMode",
    async (network) => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const { docker, calls } = fakeDocker({ dockerId: `docker-${network}` });
      const { proxy } = fakeProxy();
      const sandbox = await LocalDockerSandboxClient.create({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker,
        store,
        runInTx: tx,
        instanceId: inst.id,
        proxy,
      });
      await sandbox.create({
        taskId: "019d0000-0000-7000-8000-0000000000d4",
        image: "alpine",
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network,
        dockerSocket: false,
      });
      expect(expectDefined(calls.create[0], "first create call").HostConfig?.NetworkMode).toBe(
        network,
      );
    },
  );

  it("unregisters the proxy on stopTask", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-x" });
    const { proxy, unregisters } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000bbb",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-2" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    await sandbox.deleteByTaskId("019d0000-0000-7000-8000-000000000bbb");
    expect(unregisters).toEqual(["019d0000-0000-7000-8000-000000000bbb"]);
  });

  it("rolls back the proxy registration when Docker createContainer fails", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker();
    docker.createContainer.mockRejectedValue(new Error("daemon refused"));
    const { proxy, registers, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await expect(
      sandbox.create({
        taskId: "019d0000-0000-7000-8000-000000000ccc",
        worktree: { hostPath: "/tmp/wt" },
        homeVolume: { volumeName: "vol-3" },
        image: "alpine",
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "bridge",
        dockerSocket: true,
      }),
    ).rejects.toThrow("daemon refused");

    expect(registers).toHaveLength(1); // only the unanchored register
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      {
        taskId: "019d0000-0000-7000-8000-000000000ccc",
        socketPath: "/var/lib/cogmo/sockets/019d0000-0000-7000-8000-000000000ccc.sock",
      },
    ]);
  });

  it("rolls back the proxy registration when container.start fails", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-fail-start", failStart: true });
    const { proxy, registers, anchors, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await expect(
      sandbox.create({
        taskId: "019d0000-0000-7000-8000-000000000ddd",
        worktree: { hostPath: "/tmp/wt" },
        homeVolume: { volumeName: "vol-4" },
        image: "alpine",
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "bridge",
        dockerSocket: true,
      }),
    ).rejects.toThrow("boom");

    // The register and the anchor fired (the container was created; only
    // start failed); the release rolls the registration back.
    expect(registers).toHaveLength(1);
    expect(anchors).toHaveLength(1);
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      {
        taskId: "019d0000-0000-7000-8000-000000000ddd",
        socketPath: "/var/lib/cogmo/sockets/019d0000-0000-7000-8000-000000000ddd.sock",
      },
    ]);
    // The supervisor removed the container, so the row is `reaped`.
    const row = await tx((trx) => store.getContainerByDockerId(trx, "docker-fail-start"));
    expect(row?.status).toBe("reaped");
    expect(row?.reapedReason).toBe("start_failed");
  });

  it("works without a proxy (no socket mount, no register calls)", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-no-proxy" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      // proxy intentionally omitted
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000eee",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-5" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });

    const hostConfig = expectDefined(calls.create[0], "first create call").HostConfig;
    expect(hostConfig?.Binds ?? []).toContain("/tmp/wt:/workspace");
    expect(
      (hostConfig?.Binds ?? []).find((b) => b.includes("/var/run/docker.sock")),
    ).toBeUndefined();
    expect((hostConfig?.Mounts ?? []).map((m) => m.Target)).not.toContain("/var/run/docker.sock");
  });

  it("mounts no socket and registers no scope for a session without dockerSocket", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-no-socket" });
    const { proxy, registers } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000e01",
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "none",
      dockerSocket: false,
    });

    expect(registers).toEqual([]);
    const hostConfig = expectDefined(calls.create[0], "first create call").HostConfig;
    expect(
      (hostConfig?.Binds ?? []).find((b) => b.includes("/var/run/docker.sock")),
    ).toBeUndefined();
    expect((hostConfig?.Mounts ?? []).map((m) => m.Target)).not.toContain("/var/run/docker.sock");
  });

  /** The salvage create's failure, arranged on its own container. */
  const SALVAGE_FAILURES: ReadonlyArray<{
    failure: string;
    /** `unknown`: no `cogmo_instances` row, so `insertContainer` fails on the FK. */
    instance: "live" | "unknown";
    arrange: (docker: ReturnType<typeof mock<DockerFacade>>, salvage: DockerContainer) => void;
  }> = [
    {
      failure: "the daemon refuses the create",
      instance: "live",
      arrange: (docker) => docker.createContainer.mockRejectedValueOnce(new Error("refused")),
    },
    {
      failure: "the row insert fails",
      instance: "unknown",
      arrange: (docker, salvage) => docker.createContainer.mockResolvedValueOnce(salvage),
    },
    {
      failure: "the container does not start",
      instance: "live",
      arrange: (docker, salvage) => {
        docker.createContainer.mockResolvedValueOnce(salvage);
        vi.mocked(salvage.start).mockRejectedValue(new Error("boom"));
      },
    },
    {
      failure: "its row is finished mid-start",
      instance: "live",
      arrange: (docker, salvage) => {
        docker.createContainer.mockResolvedValueOnce(salvage);
        vi.mocked(salvage.start).mockImplementation(async () => {
          await db.execute(
            sql`UPDATE containers SET status = 'reaped', reaped_reason = 'ttl_expired', exited_at = now() WHERE docker_id = 'docker-salvage'`,
          );
        });
      },
    },
  ];

  it.each(SALVAGE_FAILURES)(
    "a failed create without dockerSocket releases no scope, even one registered under its task id, when $failure",
    async ({ instance, arrange }) => {
      // The salvage session shares its coding task's id.
      const taskId = "019d0000-0000-7000-8000-000000000e02";
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const { docker } = fakeDocker({ dockerId: "docker-coding" });
      const { proxy, registers, unregisters, releases } = fakeProxy();
      const clientOn = (instanceId: string) =>
        LocalDockerSandboxClient.create({
          volumeNameLock: new InMemoryVolumeNameLock(),
          docker,
          store,
          runInTx: tx,
          instanceId,
          proxy,
        });
      const spec = {
        taskId,
        worktree: { hostPath: "/tmp/wt" },
        image: "alpine",
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "bridge",
      } as const;
      await (await clientOn(inst.id)).create({ ...spec, dockerSocket: true });
      expect(registers).toHaveLength(1);

      const salvage = mock<DockerContainer>();
      Object.defineProperty(salvage, "id", { value: "docker-salvage", configurable: true });
      arrange(docker, salvage);
      const salvageClient = await clientOn(
        instance === "live" ? inst.id : "019d0000-0000-7000-8000-000000000bad",
      );

      await expect(salvageClient.create({ ...spec, dockerSocket: false })).rejects.toThrow();

      expect(registers).toHaveLength(1);
      expect(unregisters).toEqual([]);
      expect(releases).toEqual([]);
    },
  );

  it("bind-mounts the askpass dir read-only when askpassMount is provided", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-askpass" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000fff",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-ap" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
      askpass: {
        hostDir: "/var/lib/cogmo/askpass/019d0000-0000-7000-8000-000000000fff",
        containerDir: "/tmp/cogmo-askpass",
      },
    });

    const binds = expectDefined(calls.create[0], "first create call").HostConfig?.Binds ?? [];
    expect(binds).toContain(
      "/var/lib/cogmo/askpass/019d0000-0000-7000-8000-000000000fff:/tmp/cogmo-askpass:ro",
    );
  });

  it("mounts a read-only worktree and the scratch directories, whose source must exist", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-scratch" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000ffe",
      worktree: { hostPath: "/tmp/wt", readOnly: true },
      scratch: [{ hostPath: "/tmp/wt.verify/tree", containerPath: "/cogmo-verify/tree" }],
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: false,
    });

    const host = expectDefined(calls.create[0], "first create call").HostConfig;
    expect(host?.Binds).toContain("/tmp/wt:/workspace:ro");
    expect(host?.Mounts).toContainEqual({
      Type: "bind",
      Source: "/tmp/wt.verify/tree",
      Target: "/cogmo-verify/tree",
    });
  });

  it("stopTask wipes the askpass dir when askpassBaseDir is configured", async () => {
    const { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const baseDir = mkdtempSync(join(tmpdir(), "cogmo-supervisor-askpass-"));
    const taskDir = join(baseDir, "019d0000-0000-7000-8000-000000abcdef");
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, "pat"), "secret");

    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-stopAskpass" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      askpassBaseDir: baseDir,
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000abcdef",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-stop-askpass" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    expect(existsSync(taskDir)).toBe(true);

    await sandbox.deleteByTaskId("019d0000-0000-7000-8000-000000abcdef");
    expect(existsSync(taskDir)).toBe(false);

    rmSync(baseDir, { recursive: true, force: true });
  });

  it("stopTask wipes the askpass dir even when the cascade kill throws", async () => {
    // Pins the `try/finally` invariant in `stopTask`: an unexpected Docker
    // error during the cascade kill must NOT prevent askpass cleanup.
    // Without this guarantee a kill-side flake leaks per-task PAT +
    // signing-key material under `${askpassBaseDir}/<taskId>`. Companion to
    // the happy-path test above — together they cover both branches of
    // the finally.
    const { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");

    const baseDir = mkdtempSync(join(tmpdir(), "cogmo-supervisor-askpass-fail-"));
    const taskId = "019d0000-0000-7000-8000-000000feedee";
    const taskDir = join(baseDir, taskId);
    mkdirSync(taskDir, { recursive: true });
    writeFileSync(join(taskDir, "pat"), "secret");

    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    // Custom docker stub: kill rejects with a non-recoverable error
    // (statusCode 500 — not the 304/409/404 the supervisor swallows). The
    // error must propagate out of the for-loop into the finally without
    // skipping cleanupAskpass.
    const start = vi.fn(async () => {});
    const inspect = vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} }));
    const kill = vi.fn(async () => {
      const err: Error & { statusCode?: number } = new Error("daemon i/o error");
      err.statusCode = 500;
      throw err;
    });
    const remove = vi.fn(async () => {});
    const docker = {
      createContainer: vi.fn(async () => ({ id: "docker-killfail", start, remove, inspect })),
      listContainers: vi.fn(async () => []),
      getContainer: () => ({ inspect, kill, remove }),
      info: vi.fn(async () => ({ Runtimes: { runc: { path: "runc" } } })),
    } as unknown as DockerFacade;
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      askpassBaseDir: baseDir,
    });

    await sandbox.create({
      taskId,
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-killfail" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    expect(existsSync(taskDir)).toBe(true);

    // The thrown kill error escapes stopTask (the finally re-raises after
    // running cleanup), but the askpass dir must already be gone by then.
    await expect(sandbox.deleteByTaskId(taskId)).rejects.toThrow("daemon i/o error");
    expect(kill).toHaveBeenCalled();
    expect(existsSync(taskDir)).toBe(false);

    rmSync(baseDir, { recursive: true, force: true });
  });

  it("stopTask is a no-op for askpass when no baseDir is configured", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-noaskpass" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-0000000fffff",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-no-askpass" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    // Just shouldn't throw — there's nothing on disk to clean.
    await sandbox.deleteByTaskId("019d0000-0000-7000-8000-0000000fffff");
  });

  it("threads spec.env into HostConfig.Env on the create call", async () => {
    // Pins the contract for coding-delegation's CLAUDE_CODE_OAUTH_TOKEN
    // injection: the orchestrator hands us env, we lift it onto the
    // container's process env, and nothing leaks onto the home volume or
    // labels. KEY=VALUE encoding follows dockerode's array convention.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-env" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000e10",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-env" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
      env: { CLAUDE_CODE_OAUTH_TOKEN: "sk-test-123", FOO: "bar" },
    });
    const createSpec = calls.create[0] as DockerCreateCallArgs & { Env?: string[] };
    expect(createSpec.Env).toEqual(["CLAUDE_CODE_OAUTH_TOKEN=sk-test-123", "FOO=bar"]);
  });

  it("omits HostConfig.Env entirely when spec.env is absent", async () => {
    // Without an explicit env, dockerode's container should pick up the
    // image's default env — we must NOT pass an empty array, which would
    // override that.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-no-env" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    await sandbox.create({
      taskId: "019d0000-0000-7000-8000-000000000e11",
      worktree: { hostPath: "/tmp/wt" },
      homeVolume: { volumeName: "vol-no-env" },
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    const createSpec = calls.create[0] as DockerCreateCallArgs & { Env?: string[] };
    expect(createSpec.Env).toBeUndefined();
  });

  it("shutdown closes the proxy", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker();
    const { proxy } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    await sandbox.shutdown();
    expect(proxy.close).toHaveBeenCalledTimes(1);
  });
});

describe("LocalDockerSandboxClient — container row transitions", () => {
  const TASK_ID = "019d0000-0000-7000-8000-00000000f00d";
  const SPEC = {
    taskId: TASK_ID,
    worktree: { hostPath: "/tmp/wt" },
    homeVolume: { volumeName: "vol-race" },
    image: "alpine",
    resourceLimits: RESOURCE_LIMITS,
    expiresAt: new Date(Date.now() + 60_000),
    network: "bridge" as const,
    dockerSocket: true,
  };

  it("deleteByTaskId leaves a row the reaper finished during the kill untouched", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-raced" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    const session = await sandbox.create(SPEC);
    const EARLIER = "2026-04-27T11:00:00.000Z";
    // The reaper's TTL pass reaps the row while the cascade is killing the container.
    container.kill.mockImplementation(async () => {
      await db.execute(
        sql`UPDATE containers SET status = 'reaped', reaped_reason = 'ttl_expired', exited_at = ${EARLIER}::timestamptz WHERE id = ${session.state.containerRowId}`,
      );
    });

    await sandbox.deleteByTaskId(TASK_ID);

    const row = await tx((trx) => store.getContainer(trx, session.state.containerRowId));
    expect(row?.status).toBe("reaped");
    expect(row?.exitedAt?.toISOString()).toBe(EARLIER);
  });

  it("deleteByTaskId reaps a row that create() moved to running during the kill", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-fwd" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    // A `starting` row: the daemon has the container and a `create()` is
    // between `createContainer` and its running transition.
    const row = await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-fwd",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {
          [LABEL_MANAGED]: "true",
          [LABEL_INSTANCE]: inst.id,
          "cogmo.root_task": TASK_ID,
          "cogmo.parent": "",
          "cogmo.depth": "0",
        },
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );
    // `create()` commits `starting → running` while the cascade is killing.
    container.kill.mockImplementation(async () => {
      await tx((trx) =>
        store.transitionContainerStatus(trx, {
          id: row.id,
          from: "starting",
          to: "running",
          at: new Date(),
        }),
      );
    });

    await sandbox.deleteByTaskId(TASK_ID);

    const reaped = await tx((trx) => store.getContainer(trx, row.id));
    expect(reaped?.status).toBe("reaped");
    expect(reaped?.reapedReason).toBe("cascade");
  });

  it("deleteByTaskId waits for a removal another path has in progress to finish", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-removing" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    await sandbox.create(SPEC);
    // The crash reconcile is removing the same container.
    container.remove.mockRejectedValue(
      Object.assign(new Error("in progress"), { statusCode: 409 }),
    );
    container.inspect.mockReset();
    container.inspect
      .mockResolvedValueOnce({ State: { Status: "removing" }, HostConfig: {} })
      .mockRejectedValue(Object.assign(new Error("no such container"), { statusCode: 404 }));

    await sandbox.deleteByTaskId(TASK_ID);

    expect(container.inspect).toHaveBeenCalledTimes(2);
    const row = await tx((trx) => store.getContainerByDockerId(trx, "docker-removing"));
    expect(row?.status).toBe("reaped");
    expect(row?.reapedReason).toBe("cascade");
  });

  const RUNNING: ContainerInspect = { State: { Status: "running" }, HostConfig: {} };

  /** `deleteByTaskId`, settled or not once `ms` of fake time has passed. */
  async function deleteAfter(
    sandbox: LocalDockerSandboxClient,
    ms: number,
  ): Promise<"resolved" | "rejected" | "pending"> {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      let settled: "resolved" | "rejected" | "pending" = "pending";
      void sandbox.deleteByTaskId(TASK_ID).then(
        () => {
          settled = "resolved";
        },
        () => {
          settled = "rejected";
        },
      );
      await vi.advanceTimersByTimeAsync(ms);
      return settled;
    } finally {
      vi.useRealTimers();
    }
  }

  it.each([
    { jump: "backward", ms: -60_000 },
    { jump: "forward", ms: 60_000 },
  ])("deleteByTaskId's deadline ignores a wall clock set $jump", async ({ ms }) => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-clock" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    await sandbox.create(SPEC);
    container.remove.mockRejectedValue(
      Object.assign(new Error("in progress"), { statusCode: 409 }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      let settled: "rejected" | "pending" = "pending";
      void sandbox.deleteByTaskId(TASK_ID).catch(() => {
        settled = "rejected";
      });
      await vi.advanceTimersByTimeAsync(1_000);
      vi.setSystemTime(Date.now() + ms);
      await vi.advanceTimersByTimeAsync(18_000);
      expect(settled).toBe("pending");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(settled).toBe("rejected");
    } finally {
      vi.useRealTimers();
    }
  });

  it("deleteByTaskId leaves an unconfirmed removal's row for the next delete, which rejects too", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-unconfirmed" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    const session = await sandbox.create(SPEC);
    container.remove.mockRejectedValue(
      Object.assign(new Error("in progress"), { statusCode: 409 }),
    );

    expect(await deleteAfter(sandbox, 21_000)).toBe("rejected");
    const row = await tx((trx) => store.getContainer(trx, session.state.containerRowId));
    expect(row?.status).not.toBe("reaped");
    expect(await deleteAfter(sandbox, 21_000)).toBe("rejected");
  });

  it("deleteByTaskId does not resolve early when the crash reconcile got the 409 first", async () => {
    const crashed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-reconciling",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: crashed.id,
      }),
    );
    const { docker, container } = mockDockerFacade();
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-reconciling", {
        [LABEL_MANAGED]: "true",
        [LABEL_INSTANCE]: crashed.id,
      }),
    ]);
    container.remove.mockRejectedValue(
      Object.assign(new Error("in progress"), { statusCode: 409 }),
    );
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });
    await sandbox.reconcileCrashedInstances(current.id);

    expect(await deleteAfter(sandbox, 21_000)).toBe("rejected");
  });

  it.each([
    [
      "slow inspects",
      () => new Promise<ContainerInspect>((resolve) => setTimeout(() => resolve(RUNNING), 15_000)),
    ],
    ["an unresponsive daemon", () => new Promise<ContainerInspect>(() => undefined)],
  ])("deleteByTaskId's confirmation ends at its deadline with %s", async (_label, inspect) => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-slow" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    await sandbox.create(SPEC);
    container.remove.mockRejectedValue(
      Object.assign(new Error("in progress"), { statusCode: 409 }),
    );
    container.inspect.mockImplementation(inspect);

    expect(await deleteAfter(sandbox, 20_500)).toBe("rejected");
  });

  it("deleteByTaskId rejects when a removal in progress is not confirmed gone", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-stuck" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    await sandbox.create(SPEC);
    container.remove.mockRejectedValue(
      Object.assign(new Error("in progress"), { statusCode: 409 }),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    try {
      const deleted = sandbox.deleteByTaskId(TASK_ID);
      const settled = expect(deleted).rejects.toThrow(/docker-stuck/);
      await vi.advanceTimersByTimeAsync(60_000);
      await settled;
    } finally {
      vi.useRealTimers();
    }
  });

  it("create kills and removes the container it started when its row was finished mid-start", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = fakeDocker({ dockerId: "docker-midstart" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    // A cascade finishes the row between `start` being issued and the
    // running transition.
    container.start.mockImplementation(async () => {
      await db.execute(
        sql`UPDATE containers SET status = 'reaped', reaped_reason = 'ttl_expired', exited_at = now() WHERE docker_id = 'docker-midstart'`,
      );
    });

    await expect(sandbox.create(SPEC)).rejects.toThrow(/was reaped before it finished starting/);
    expect(container.kill).toHaveBeenCalledWith({
      signal: "SIGTERM",
      abortSignal: expect.any(AbortSignal),
    });
    expect(container.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
  });

  it("create rejects a CPU limit below one nano-CPU before the daemon sees it", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-subnano" });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(
      sandbox.create({ ...SPEC, resourceLimits: { ...RESOURCE_LIMITS, cpus: 1e-10 } }),
    ).rejects.toThrow("resource limits");

    expect(calls.create).toEqual([]);
  });

  it("create removes the container and releases the proxy when the row insert fails", async () => {
    // No `cogmo_instances` row for this id, so `insertContainer` fails on the
    // FK after the daemon has already created the container.
    const { docker, container, calls } = fakeDocker({ dockerId: "docker-rowless" });
    const { proxy, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: "019d0000-0000-7000-8000-000000000bad",
      proxy,
    });

    await expect(sandbox.create(SPEC)).rejects.toThrow();

    expect(calls.create).toHaveLength(1);
    expect(calls.start).toBe(0);
    expect(calls.remove).toBe(1);
    expect(container.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      { taskId: TASK_ID, socketPath: `/var/lib/cogmo/sockets/${TASK_ID}.sock` },
    ]);
  });

  it("create reaps its container and rejects, starting nothing, when the task is torn down before its anchor", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container, calls } = fakeDocker({ dockerId: "docker-torn-down" });
    const { proxy, registers, unregisters, releases } = fakeProxy();
    // The task's registration is gone by the time its row exists.
    vi.mocked(proxy.anchorTask).mockReturnValue(err({ kind: "not_serving" }));
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await expect(sandbox.create(SPEC)).rejects.toThrow(/torn down/);

    expect(registers).toHaveLength(1);
    expect(proxy.anchorTask).toHaveBeenCalledWith(
      TASK_ID,
      `/var/lib/cogmo/sockets/${TASK_ID}.sock`,
      { rowId: expect.any(String), dockerId: "docker-torn-down" },
    );
    expect(calls.start).toBe(0);
    expect(container.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
    // The teardown that dropped the registration owns its socket.
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([]);
    const row = await tx((trx) => store.getContainerByDockerId(trx, "docker-torn-down"));
    expect(row).toMatchObject({ status: "reaped", reapedReason: "cascade" });
  });

  it("create still rejects, starting nothing, when the daemon refuses the reap of a torn-down task's container", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container, calls } = fakeDocker({ dockerId: "docker-torn-down-refused" });
    container.kill.mockRejectedValue(Object.assign(new Error("daemon i/o"), { statusCode: 500 }));
    const { proxy } = fakeProxy();
    vi.mocked(proxy.anchorTask).mockReturnValue(err({ kind: "not_serving" }));
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await expect(sandbox.create(SPEC)).rejects.toThrow(/torn down/);

    expect(calls.start).toBe(0);
    expect(container.remove).not.toHaveBeenCalled();
    // The reap removes before it transitions, so the refused one leaves the
    // row live for the TTL pass rather than reaped over a running container.
    const row = await tx((trx) => store.getContainerByDockerId(trx, "docker-torn-down-refused"));
    expect(row?.status).toBe("starting");
  });

  it("create's rollback releases only the registration it got, leaving a newer one serving", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-rolled-back" });
    const socketDir = await mkdtemp(join(tmpdir(), "cogmo-supervisor-release-"));
    const proxy = await CogmoSocketProxy.create({
      socketDir,
      containerRows: mock<ContainerRows>(),
      childContainers: mock<ChildContainers>(),
      taskNetworks: mock<TaskNetworks>(),
      taskVolumes: mock<TaskVolumes>(),
      volumeNameLock: new InMemoryVolumeNameLock(),
      skillsDepsVolume: "cogmo-skills-deps-cache",
    });
    // While the row insert is in flight, the task is torn down and another
    // create registers it again; then the insert fails.
    const newer: string[] = [];
    const tornDownThenFailing: Transactor = async () => {
      await proxy.unregisterTask(TASK_ID);
      const path = await proxy.registerTask({
        taskId: TASK_ID,
        anchor: null,
        parentDepth: 0,
        cgroupParent: "cogmo-task-other.slice",
        instanceId: inst.id,
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: SPEC.expiresAt,
      });
      newer.push(path);
      throw Object.assign(new Error("connection reset"), { code: "ECONNRESET" });
    };
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tornDownThenFailing,
      instanceId: inst.id,
      proxy,
    });
    try {
      await expect(sandbox.create(SPEC)).rejects.toThrow("connection reset");

      const served = expectDefined(newer[0], "the newer registration's path");
      const anchored = proxy.anchorTask(TASK_ID, served, { rowId: "r", dockerId: "d" });
      expect(anchored.isOk()).toBe(true);
    } finally {
      await proxy.close();
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  it("create reaps its container and leaves a newer registration unanchored when the task is torn down and registered again before its anchor", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container, calls } = fakeDocker({ dockerId: "docker-slow-anchor" });
    const socketDir = await mkdtemp(join(tmpdir(), "cogmo-supervisor-reanchor-"));
    const containerRows = mock<ContainerRows>();
    const proxy = await CogmoSocketProxy.create({
      socketDir,
      containerRows,
      childContainers: mock<ChildContainers>(),
      taskNetworks: mock<TaskNetworks>(),
      taskVolumes: mock<TaskVolumes>(),
      volumeNameLock: new InMemoryVolumeNameLock(),
      skillsDepsVolume: "cogmo-skills-deps-cache",
    });
    // The row insert commits; before the anchor update the task is torn
    // down and another create registers it again.
    const newer: string[] = [];
    let inserted = false;
    const tornDownAfterInsert: Transactor = async (cb) => {
      const result = await tx(cb);
      if (!inserted) {
        inserted = true;
        await proxy.unregisterTask(TASK_ID);
        newer.push(
          await proxy.registerTask({
            taskId: TASK_ID,
            anchor: null,
            parentDepth: 0,
            cgroupParent: "cogmo-task-other.slice",
            instanceId: inst.id,
            resourceLimits: RESOURCE_LIMITS,
            ttlExpiresAt: SPEC.expiresAt,
          }),
        );
      }
      return result;
    };
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tornDownAfterInsert,
      instanceId: inst.id,
      proxy,
    });
    try {
      await expect(sandbox.create(SPEC)).rejects.toThrow(/torn down/);

      expect(calls.start).toBe(0);
      expect(container.remove).toHaveBeenCalledWith({
        force: true,
        v: true,
        abortSignal: expect.any(AbortSignal),
      });
      expect(
        await tx((trx) => store.getContainerByDockerId(trx, "docker-slow-anchor")),
      ).toMatchObject({ status: "reaped", reapedReason: "cascade" });
      // Unanchored, the newer registration answers a request that checks
      // ownership unavailable without reading a row.
      const served = expectDefined(newer[0], "the newer registration's path");
      const r = await requestOverSocket(served, { method: "GET", path: "/containers/x/json" });
      expect(r.status, r.body).toBe(503);
      expect(containerRows.forTask).not.toHaveBeenCalled();
    } finally {
      await proxy.close();
      await rm(socketDir, { recursive: true, force: true });
    }
  });

  it("deleteByTaskId reaps the task's rows when the proxy's teardown rejects", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-teardown-rejects" });
    const { proxy } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    const session = await sandbox.create(SPEC);
    vi.mocked(proxy.unregisterTask).mockRejectedValue(new Error("socket busy"));

    await sandbox.deleteByTaskId(TASK_ID);

    expect(await tx((trx) => store.getContainer(trx, session.state.containerRowId))).toMatchObject({
      status: "reaped",
      reapedReason: "cascade",
    });
  });

  it("deleteByTaskId reaps a child whose row a create in flight inserted during the proxy's teardown", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-parent-teardown" });
    const { proxy } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    const session = await sandbox.create(SPEC);
    // The proxy's teardown waits for a create the daemon has answered, whose
    // row lands before `unregisterTask` resolves.
    let childRowId = "";
    vi.mocked(proxy.unregisterTask).mockImplementation(async () => {
      const child = await tx((trx) =>
        store.insertContainer(trx, {
          dockerId: "docker-child-in-flight",
          parentId: session.state.containerRowId,
          rootTaskId: TASK_ID,
          depth: 1,
          image: "alpine",
          runtime: "runc",
          labels: { [LABEL_MANAGED]: "true", [LABEL_INSTANCE]: inst.id },
          resourceLimits: RESOURCE_LIMITS,
          ttlExpiresAt: SPEC.expiresAt,
          instanceId: inst.id,
        }),
      );
      childRowId = child.id;
    });

    await sandbox.deleteByTaskId(TASK_ID);

    const child = await tx((trx) => store.getContainer(trx, childRowId));
    expect(child?.status).toBe("reaped");
    expect(child?.reapedReason).toBe("cascade");
  });

  it("a start failure whose kill the daemon refuses leaves the row starting and surfaces the start error", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container, calls } = fakeDocker({ dockerId: "docker-refuse", failStart: true });
    container.kill.mockRejectedValue(Object.assign(new Error("daemon i/o"), { statusCode: 500 }));
    const { proxy, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await expect(sandbox.create(SPEC)).rejects.toThrow("boom");

    // The refusal is a value: no remove, no transition, and the TTL pass
    // reaps the row at expiry.
    expect(calls.remove).toBe(0);
    const row = await tx((trx) => store.getContainerByDockerId(trx, "docker-refuse"));
    expect(row?.status).toBe("starting");
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      { taskId: TASK_ID, socketPath: `/var/lib/cogmo/sockets/${TASK_ID}.sock` },
    ]);
  });

  it("a start failure whose reap throws still releases the proxy and surfaces the start error", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, calls } = fakeDocker({ dockerId: "docker-reap-throws", failStart: true });
    const { proxy, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    // The first transition after the insert is the start-failure reap's.
    const spy = vi
      .spyOn(store, "transitionContainerStatus")
      .mockRejectedValueOnce(new Error("connection reset"));
    try {
      await expect(sandbox.create(SPEC)).rejects.toThrow("boom");
    } finally {
      spy.mockRestore();
    }

    // The daemon object went before the transition threw; the row stays
    // `starting` and the TTL pass reaps it at expiry.
    expect(calls.remove).toBe(1);
    const row = await tx((trx) => store.getContainerByDockerId(trx, "docker-reap-throws"));
    expect(row?.status).toBe("starting");
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      { taskId: TASK_ID, socketPath: `/var/lib/cogmo/sockets/${TASK_ID}.sock` },
    ]);
  });

  it("a finished row after a successful start with a refused kill still throws and releases the proxy", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container, calls } = fakeDocker({ dockerId: "docker-midstart-refused" });
    const { proxy, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    container.start.mockImplementation(async () => {
      await db.execute(
        sql`UPDATE containers SET status = 'reaped', reaped_reason = 'ttl_expired', exited_at = now() WHERE docker_id = 'docker-midstart-refused'`,
      );
    });
    container.kill.mockRejectedValue(Object.assign(new Error("daemon i/o"), { statusCode: 500 }));

    await expect(sandbox.create(SPEC)).rejects.toThrow(/was reaped before it finished starting/);

    // Residual (design/sandbox.md → Container state machine): the container
    // stays on the daemon under a terminal row until the instance row closes.
    expect(calls.remove).toBe(0);
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      { taskId: TASK_ID, socketPath: `/var/lib/cogmo/sockets/${TASK_ID}.sock` },
    ]);
  });

  it("a failing proxy release does not mask the start error", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = fakeDocker({ dockerId: "docker-busy-sock", failStart: true });
    const { proxy } = fakeProxy();
    vi.mocked(proxy.releaseTask).mockRejectedValue(new Error("socket busy"));
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });

    await expect(sandbox.create(SPEC)).rejects.toThrow("boom");
    expect(proxy.releaseTask).toHaveBeenCalledWith(
      TASK_ID,
      `/var/lib/cogmo/sockets/${TASK_ID}.sock`,
    );
  });

  it("create surfaces the insert error, not the remove error, when both fail", async () => {
    const { docker, container } = fakeDocker({ dockerId: "docker-rowless-stuck" });
    container.remove.mockRejectedValue(
      Object.assign(new Error("daemon i/o error"), { statusCode: 500 }),
    );
    const { proxy, unregisters, releases } = fakeProxy();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: "019d0000-0000-7000-8000-000000000bad",
      proxy,
    });

    // The FK violation from `insertContainer` is what the caller sees; the
    // failed remove is logged and left to the orphan pass.
    await expect(sandbox.create(SPEC)).rejects.toThrow(/insert into "containers"/);
    expect(container.remove).toHaveBeenCalledTimes(1);
    expect(unregisters).toEqual([]);
    expect(releases).toEqual([
      { taskId: TASK_ID, socketPath: `/var/lib/cogmo/sockets/${TASK_ID}.sock` },
    ]);
  });
});

describe("LocalDockerSandboxClient — execStreaming.dispose()", () => {
  /**
   * A stream that never ends on its own: `dispose()` settles the exec,
   * stops the command's process group through a second exec, and resolves.
   */
  it("dispose() stops the command through a kill exec, then resolves", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));

    // Hijacked stream that never emits 'end' or 'error' on its own —
    // mimics a long-running exec that's still attached to the daemon.
    const { PassThrough } = await import("node:stream");
    const hijack = new PassThrough();
    const execObj = {
      start: vi.fn(async () => hijack),
      inspect: vi.fn(async () => ({ ExitCode: 137 })),
    };
    const containerObj = {
      exec: stubContainerExec(execObj),
      inspect: vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} })),
      kill: vi.fn(),
      remove: vi.fn(),
    };
    const docker = {
      info: vi.fn(async () => ({ Runtimes: { runc: { path: "runc" } } })),
      createContainer: vi.fn(async () => ({
        id: "docker-dispose",
        start: vi.fn(),
        remove: vi.fn(),
        inspect: vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} })),
      })),
      getContainer: vi.fn(() => containerObj),
      listContainers: vi.fn(async () => []),
      // demuxStream is normally dockerode's frame parser — bypass it
      // since we're not feeding real Docker frames.
      modem: { demuxStream: vi.fn() },
    } as unknown as DockerFacade;
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.create({
      taskId: "019d0000-0000-7000-8000-00000000d150",
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    const handle = await session.execStreaming(["sleep", "infinity"]);

    await handle.dispose();

    expect(await handle.exited).toEqual(err({ kind: "disposed" }));
    const cmds = containerObj.exec.mock.calls.map(([opts]) => opts.Cmd);
    expect(cmds).toHaveLength(2);
    const [run, kill] = cmds;
    // The command records its group in a file; the kill exec reads the same file.
    expect(run?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(run?.slice(4)).toEqual(["sleep", "infinity"]);
    expect(kill?.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(kill?.slice(3)).toEqual(["cogmo-exec-kill", run?.[3]]);
    expect(hijack.destroyed).toBe(true);
  });

  // Per-callsite timeoutMs cap: the hijacked socket might hold half-open
  // (kernel keepalive lag, daemon stall) even when the in-container
  // process has stopped writing. The total cap rejects `wait()` with a
  // total-deadline `ExecError` and tears the stream down via the same path
  // `dispose()` uses.
  it("timeoutMs: total cap on a held-open stream rejects wait() with a total-deadline ExecError", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { PassThrough } = await import("node:stream");
    const hijack = new PassThrough();
    const execObj = {
      start: vi.fn(async () => hijack),
      inspect: vi.fn(async () => ({ ExitCode: 137 })),
    };
    const containerObj = {
      exec: stubContainerExec(execObj),
      inspect: vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} })),
      kill: vi.fn(),
      remove: vi.fn(),
    };
    const docker = {
      info: vi.fn(async () => ({ Runtimes: { runc: { path: "runc" } } })),
      createContainer: vi.fn(async () => ({
        id: "docker-timeout",
        start: vi.fn(),
        remove: vi.fn(),
        inspect: vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} })),
      })),
      getContainer: vi.fn(() => containerObj),
      listContainers: vi.fn(async () => []),
      modem: { demuxStream: vi.fn() },
    } as unknown as DockerFacade;
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    const session = await sandbox.create({
      taskId: "019d0000-0000-7000-8000-00000000d151",
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    const handle = await session.execStreaming(["sleep", "infinity"], {
      timeoutMs: 50,
    });

    const err = await handle.wait().catch((e: Error) => e);
    expect(err).toMatchObject({ failure: { kind: "timed_out", deadline: "total" } });
  });

  /**
   * Builds a Local-Docker sandbox session against a stub Docker facade
   * whose `demuxStream` we control. Returns the underlying hijack
   * `PassThrough`, whose end is the exec's, plus the Writables
   * `demuxStream` was passed for stdout/stderr — driven by the test
   * rather than by a real Docker frame parser.
   */
  async function makeSessionWithDemux(
    taskId: string,
    inspect: () => Promise<ExecInspect> = async () => ({ Running: false, ExitCode: 0 }),
  ): Promise<{
    session: Awaited<ReturnType<LocalDockerSandboxClient["create"]>>;
    hijack: PassThrough;
    demuxStdout: () => Writable;
    demuxStderr: () => Writable;
    execInspect: ReturnType<typeof vi.fn<() => Promise<ExecInspect>>>;
    execStart: ReturnType<typeof vi.fn<() => Promise<PassThrough>>>;
    containerExec: ReturnType<typeof stubContainerExec>;
  }> {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { PassThrough } = await import("node:stream");
    const hijack = new PassThrough();
    let outSink: Writable | undefined;
    let errSink: Writable | undefined;
    const execObj = {
      start: vi.fn(async () => hijack),
      inspect: vi.fn(inspect),
    };
    const containerObj = {
      exec: stubContainerExec(execObj),
      inspect: vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} })),
      kill: vi.fn(),
      remove: vi.fn(),
    };
    const docker = {
      info: vi.fn(async () => ({ Runtimes: { runc: { path: "runc" } } })),
      createContainer: vi.fn(async () => ({
        id: `docker-${taskId.slice(0, 6)}`,
        start: vi.fn(),
        remove: vi.fn(),
        inspect: vi.fn(async () => ({ State: { Status: "running" }, HostConfig: {} })),
      })),
      getContainer: vi.fn(() => containerObj),
      listContainers: vi.fn(async () => []),
      modem: {
        demuxStream: vi.fn((s: PassThrough, out: Writable, err: Writable) => {
          outSink = out;
          errSink = err;
          // A real demuxer reads the hijacked stream, which is what lets it end.
          s.resume();
        }),
      },
    } as unknown as DockerFacade;
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });
    const session = await sandbox.create({
      taskId,
      image: "alpine",
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    return {
      session,
      hijack,
      demuxStdout: () => expectDefined(outSink, "demuxStream stdout sink not captured yet"),
      demuxStderr: () => expectDefined(errSink, "demuxStream stderr sink not captured yet"),
      execInspect: execObj.inspect,
      execStart: execObj.start,
      containerExec: containerObj.exec,
    };
  }

  it("starts nothing for an exec the deadline settled while it was being created", async () => {
    const { session, containerExec, execStart } = await makeSessionWithDemux(
      "019d0000-0000-7000-8000-00000000d15b",
    );
    const created = Promise.withResolvers<void>();
    const createExec = containerExec.getMockImplementation();
    containerExec.mockImplementationOnce(async (opts) => {
      await created.promise;
      return expectDefined(createExec, "container.exec")(opts);
    });
    vi.useFakeTimers();
    try {
      const opening = session.execStreaming(["sleep", "infinity"], { timeoutMs: 100 });
      const failure = opening.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(100);
      expect(await failure).toMatchObject({ failure: { kind: "timed_out" } });

      created.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(execStart).not.toHaveBeenCalled();
      // Nothing ran, so there is no group to kill.
      expect(containerExec).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("exit code", () => {
    it("reads it from an inspect that reports the exec exited", async () => {
      const { session, hijack, execInspect, containerExec } = await makeSessionWithDemux(
        "019d0000-0000-7000-8000-00000000d155",
        async () => ({ Running: false, ExitCode: 7 }),
      );
      const handle = await session.execStreaming(["false"]);
      hijack.end();
      expect(await handle.exited).toEqual(ok({ exitCode: 7 }));
      expect(execInspect).toHaveBeenCalledTimes(1);
      // A reaped command has nothing left to stop: no kill exec.
      await handle.dispose();
      expect(containerExec).toHaveBeenCalledTimes(1);
    });

    it("waits for an exec whose output ended before its process was reaped", async () => {
      const { session, hijack } = await makeSessionWithDemux(
        "019d0000-0000-7000-8000-00000000d156",
        vi
          .fn<() => Promise<ExecInspect>>()
          .mockResolvedValueOnce({ Running: true, ExitCode: null })
          .mockResolvedValue({ Running: false, ExitCode: 3 }),
      );
      const handle = await session.execStreaming(["sh", "-c", "exit 3"]);
      hijack.end();
      expect(await handle.exited).toEqual(ok({ exitCode: 3 }));
    });

    it("reads no exit code off an exec that still reports Running", async () => {
      const { session, hijack } = await makeSessionWithDemux(
        "019d0000-0000-7000-8000-00000000d158",
        vi
          .fn<() => Promise<ExecInspect>>()
          .mockResolvedValueOnce({ Running: true, ExitCode: 0 })
          .mockResolvedValue({ Running: false, ExitCode: 3 }),
      );
      const handle = await session.execStreaming(["sh", "-c", "exit 3"]);
      hijack.end();
      expect(await handle.exited).toEqual(ok({ exitCode: 3 }));
    });

    it("stops re-inspecting once the idle deadline settles the run", async () => {
      const { session, hijack, execInspect } = await makeSessionWithDemux(
        "019d0000-0000-7000-8000-00000000d159",
        async () => ({ Running: true, ExitCode: null }),
      );
      vi.useFakeTimers();
      try {
        const handle = await session.execStreaming(["sleep", "infinity"], { idleTimeoutMs: 100 });
        hijack.end();
        await vi.advanceTimersByTimeAsync(100);
        expect(await handle.exited).toEqual(
          err({ kind: "timed_out", deadline: "idle", timeoutMs: 100 }),
        );
        const inspects = execInspect.mock.calls.length;
        await vi.advanceTimersByTimeAsync(5_000);
        expect(execInspect).toHaveBeenCalledTimes(inspects);
      } finally {
        vi.useRealTimers();
      }
    });

    it("re-inspects after 20 ms, doubling the wait up to 250 ms, and gives up after 2 s", async () => {
      const inspectedAt: number[] = [];
      const { session, hijack } = await makeSessionWithDemux(
        "019d0000-0000-7000-8000-00000000d15c",
        async () => {
          inspectedAt.push(Date.now());
          return { Running: true, ExitCode: null };
        },
      );
      vi.useFakeTimers();
      try {
        const handle = await session.execStreaming(["sleep", "infinity"]);
        let outcome: ExecOutcome | undefined;
        void handle.exited.then((o) => {
          outcome = o;
        });
        const endedAt = Date.now();
        hijack.end();
        await vi.advanceTimersByTimeAsync(2_050);

        expect(inspectedAt.map((t) => t - endedAt)).toEqual([
          0, 20, 60, 140, 300, 550, 800, 1_050, 1_300, 1_550, 1_800, 2_050,
        ]);
        expect(outcome?.isErr() && outcome.error).toEqual({
          kind: "no_exit_code",
          reason: expect.stringContaining("after 2050ms"),
        });
      } finally {
        vi.useRealTimers();
      }
    });

    // A running exec, and one the daemon never started, both report a null code.
    for (const [taskSuffix, inspect] of [
      ["157", { Running: true, ExitCode: null }],
      ["15a", { Running: false, ExitCode: null }],
    ] as const) {
      it(`settles no_exit_code, within the idle deadline, when the exit code never appears (Running: ${inspect.Running})`, async () => {
        const { session, hijack } = await makeSessionWithDemux(
          `019d0000-0000-7000-8000-00000000d${taskSuffix}`,
          async () => inspect,
        );
        vi.useFakeTimers();
        try {
          const handle = await session.execStreaming(["sleep", "infinity"], {
            idleTimeoutMs: 30_000,
          });
          let outcome: ExecOutcome | undefined;
          void handle.exited.then((o) => {
            outcome = o;
          });
          hijack.end();

          await vi.advanceTimersByTimeAsync(29_999);
          expect(outcome?.isErr() && outcome.error.kind).toBe("no_exit_code");
        } finally {
          vi.useRealTimers();
        }
      });
    }
  });

  // The watchdog must fire when the upstream hijacked stream produces no bytes for `idleTimeoutMs` —
  // catches a Docker exec that hangs silently mid-stream where the
  // total cap is too generous to bound.
  it("idleTimeoutMs: cap fires when the hijacked stream emits no bytes for the idle window", async () => {
    const { session } = await makeSessionWithDemux("019d0000-0000-7000-8000-00000000d152");
    const handle = await session.execStreaming(["sleep", "infinity"], {
      idleTimeoutMs: 50,
    });
    handle.stdout.on("error", () => {});
    handle.stderr.on("error", () => {});

    const err = await handle.wait().catch((e: Error) => e);
    expect(err).toMatchObject({ failure: { kind: "timed_out", deadline: "idle" } });
  });

  // Chunks demuxed before the consumer attaches its `for await`
  // must remain buffered on the PassThrough. If a `data` listener is
  // attached to the PassThrough at exec setup, the stream goes into
  // flowing mode and chunks are dropped — this test holds the line.
  it("late consumer: chunks demuxed before for-await attach are still delivered to the consumer", async () => {
    const { session, hijack, demuxStdout } = await makeSessionWithDemux(
      "019d0000-0000-7000-8000-00000000d153",
    );
    const handle = await session.execStreaming(["echo", "hi"], {
      idleTimeoutMs: 5_000,
    });

    const out = demuxStdout();
    out.write("first-chunk\n");
    out.write("second-chunk\n");
    hijack.end();

    const collected: string[] = [];
    for await (const c of handle.stdout) {
      collected.push((c as Buffer).toString("utf8"));
    }

    expect(collected.join("")).toBe("first-chunk\nsecond-chunk\n");
  });

  // The watchdog resets as output arrives, whether or not the caller's
  // streams have a consumer yet. Drip-feeds demuxed chunks under the idle
  // window WITHOUT consuming the caller's streams.
  it("late consumer: arriving output resets the idle watchdog even before the stream has a consumer", async () => {
    const { session, hijack, demuxStdout } = await makeSessionWithDemux(
      "019d0000-0000-7000-8000-00000000d154",
    );
    vi.useFakeTimers();
    try {
      const handle = await session.execStreaming(["yes"], {
        idleTimeoutMs: 100,
      });

      // Total elapsed exceeds the 100ms cap but no single gap does.
      for (let i = 0; i < 4; i++) {
        await vi.advanceTimersByTimeAsync(90);
        demuxStdout().write(`tick${i}\n`);
      }
      hijack.end();

      expect(await handle.exited).toEqual(ok({ exitCode: 0 }));
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * Crash-recovery contract — when a later activity picks a task up again, the
 * supervisor must rehydrate the prior sandbox session against the live Docker
 * daemon, not blindly trust recorded state. Two entry points serve this:
 *
 *   - `resume(state)` — caller already has the session state.
 *   - `tryResumeByTaskId(taskId)` — caller only knows the rootTaskId and asks
 *     the supervisor to find the right row.
 *
 * Both inspect the container against Docker; a 404 means the reaper got it,
 * the row's status was lying, or someone deleted it out-of-band — none of
 * which should crash the orchestrator.
 */
describe("LocalDockerSandboxClient — resume + tryResumeByTaskId (crash recovery)", () => {
  it("resume: inspect succeeds + DB row present → returns a wrapped session", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    // Seed a container row that resume() will look up.
    const taskId = "019d0000-0000-7000-8000-000000000b01";
    const row = await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-resume-1",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );

    const { docker, container } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.resume({
      taskId,
      containerRowId: row.id,
      dockerId: "docker-resume-1",
    });

    expect(session.state.dockerId).toBe("docker-resume-1");
    expect(container.inspect).toHaveBeenCalledOnce();
  });

  it("resume: refuses a checkpointed container another instance started, before its reconcile", async () => {
    const previous = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const taskId = "019d0000-0000-7000-8000-000000000b06";
    const row = await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-checkpointed",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: previous.id,
      }),
    );
    const { docker } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    await expect(
      sandbox.resume({
        taskId,
        containerRowId: row.id,
        dockerId: "docker-checkpointed",
      }),
    ).rejects.toThrow(/another instance/);
  });

  it("resume: throws when no DB row exists for the docker id (orphan state blob)", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));

    const { docker } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(
      sandbox.resume({
        taskId: "019d0000-0000-7000-8000-000000000b02",
        containerRowId: "019d0000-0000-7000-8000-000000000b03",
        dockerId: "docker-orphan",
      }),
    ).rejects.toThrow(/no DB row/);
  });

  it("resume: propagates docker.inspect errors (caller decides retry vs delete)", async () => {
    // A 404 here means "Docker no longer has this container" — the
    // resume contract is "verify the container is still present"; if
    // it isn't, the caller's exception handler decides whether to
    // start fresh or surface the error.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container } = mockDockerFacade();
    container.inspect.mockRejectedValue(
      Object.assign(new Error("no such container"), { statusCode: 404 }),
    );
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(
      sandbox.resume({
        taskId: "019d0000-0000-7000-8000-000000000b04",
        containerRowId: "019d0000-0000-7000-8000-000000000b05",
        dockerId: "docker-gone",
      }),
    ).rejects.toThrow(/no such container/);
  });

  it("tryResumeByTaskId: no rows for taskId → null", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.tryResumeByTaskId("019d0000-0000-7000-8000-000000000c01");
    expect(session).toBeNull();
  });

  it("tryResumeByTaskId: only a depth>0 row exists → null (filter, not just ordering)", async () => {
    // The contract is "root session", not "any descendant". A task with
    // only a sibling docker-in-docker child must NOT resume into it.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const taskId = "019d0000-0000-7000-8000-000000000c02";
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-child-only",
        parentId: null,
        rootTaskId: taskId,
        depth: 1,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );

    const { docker } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.tryResumeByTaskId(taskId);
    expect(session).toBeNull();
  });

  it("tryResumeByTaskId: depth=0 row wins when a depth>0 sibling also exists", async () => {
    // Ordering invariant — `listContainersForTask` returns DESC by depth,
    // and the filter picks the first depth=0 row.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const taskId = "019d0000-0000-7000-8000-000000000c0a";
    const parent = await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-parent",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-child",
        parentId: parent.id,
        rootTaskId: taskId,
        depth: 1,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );

    const { docker } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.tryResumeByTaskId(taskId);
    expect(session?.state.dockerId).toBe("docker-parent");
  });

  it("tryResumeByTaskId: a container with less life left than the caller needs is not resumed", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const taskId = "019d0000-0000-7000-8000-000000000c1c";
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-expiring",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 10 * 60_000),
        instanceId: inst.id,
      }),
    );
    const { docker } = mockDockerFacade();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    expect(await sandbox.tryResumeByTaskId(taskId, { minLifeMs: 11 * 60_000 })).toBeNull();
    const live = await sandbox.tryResumeByTaskId(taskId, { minLifeMs: 9 * 60_000 });
    expect(live?.state.dockerId).toBe("docker-expiring");
  });

  it("tryResumeByTaskId: a container the crash reconcile failed to remove is not resumed", async () => {
    const crashed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const taskId = "019d0000-0000-7000-8000-000000000c0b";
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-previous",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: crashed.id,
      }),
    );
    const { docker, container } = mockDockerFacade();
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-previous", {
        [LABEL_MANAGED]: "true",
        [LABEL_INSTANCE]: crashed.id,
      }),
    ]);
    container.kill.mockRejectedValue(Object.assign(new Error("daemon busy"), { statusCode: 500 }));
    container.remove.mockRejectedValue(
      Object.assign(new Error("daemon busy"), { statusCode: 500 }),
    );
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });
    expect((await sandbox.reconcileCrashedInstances(current.id)).orphansReaped).toBe(0);

    const session = await sandbox.tryResumeByTaskId(taskId);

    expect(session).toBeNull();
  });

  it("tryResumeByTaskId: docker.inspect returns 404 → skips that row, continues", async () => {
    // Two depth=0 candidates: the first is gone from Docker (404), the
    // second is live. Resume must walk past the dead row.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const taskId = "019d0000-0000-7000-8000-000000000c03";
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-dead",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-alive",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );

    const deadContainer = mock<DockerContainer>();
    deadContainer.inspect.mockRejectedValue(
      Object.assign(new Error("no such container"), { statusCode: 404 }),
    );
    const aliveContainer = mock<DockerContainer>();
    aliveContainer.inspect.mockResolvedValue({
      State: { Status: "running" },
      HostConfig: {},
    });
    const { docker } = mockDockerFacade();
    docker.getContainer.mockImplementation((id: string) =>
      id === "docker-dead" ? deadContainer : aliveContainer,
    );
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.tryResumeByTaskId(taskId);
    expect(session?.state.dockerId).toBe("docker-alive");
    expect(deadContainer.inspect).toHaveBeenCalledOnce();
    expect(aliveContainer.inspect).toHaveBeenCalledOnce();
  });

  it("tryResumeByTaskId: docker.inspect non-404 errors propagate (don't silently skip)", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const taskId = "019d0000-0000-7000-8000-000000000c04";
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-flaky",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );

    const { docker, container } = mockDockerFacade();
    container.inspect.mockRejectedValue(
      Object.assign(new Error("daemon unreachable"), { statusCode: 503 }),
    );
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(sandbox.tryResumeByTaskId(taskId)).rejects.toThrow(/daemon unreachable/);
  });

  it("tryResumeByTaskId: a row whose State.Status is not 'running' is skipped", async () => {
    // Container exists on the daemon but isn't actually running (paused,
    // exited, etc.) — supervisor must not return a stale session.
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const taskId = "019d0000-0000-7000-8000-000000000c05";
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-paused",
        parentId: null,
        rootTaskId: taskId,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: {},
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );

    const { docker, container } = mockDockerFacade();
    container.inspect.mockResolvedValue({ State: { Status: "paused" }, HostConfig: {} });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const session = await sandbox.tryResumeByTaskId(taskId);
    expect(session).toBeNull();
  });
});

describe("LocalDockerSandboxClient — reconcileCrashedInstances", () => {
  // Reap scope is "instance id present in this store", not "any
  // `cogmo.managed=true` container on the daemon".
  it("ignores containers labelled with an instance id not in this store", async () => {
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-foreign", {
        [LABEL_MANAGED]: "true",
        [LABEL_INSTANCE]: "00000000-0000-7000-8000-deadbeef",
      }),
    ]);

    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);
    expect(result.orphansReaped).toBe(0);
    expect(docker.getContainer).not.toHaveBeenCalled();
  });

  it("reaps containers stamped with a stale instance row from the same store", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, container } = mockDockerFacade();
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-stale", { [LABEL_MANAGED]: "true", [LABEL_INSTANCE]: stale.id }),
    ]);
    container.kill.mockResolvedValue(undefined);
    container.remove.mockResolvedValue(undefined);

    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);
    expect(result.orphansReaped).toBe(1);
    expect(container.kill).toHaveBeenCalledWith({
      signal: "SIGTERM",
      abortSignal: expect.any(AbortSignal),
    });
    expect(container.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
  });

  it("reaps a fresh rowless container a crashed create left under a prior open instance", async () => {
    const crashed = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, container } = mockDockerFacade();
    const fresh = containerInfoStub("docker-crashed-create", {
      [LABEL_MANAGED]: "true",
      [LABEL_INSTANCE]: crashed.id,
    });
    Object.defineProperty(fresh, "Created", {
      value: Math.floor(Date.now() / 1000),
      configurable: true,
    });
    docker.listContainers.mockResolvedValue([fresh]);
    container.kill.mockResolvedValue(undefined);
    container.remove.mockResolvedValue(undefined);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);

    expect(result.orphansReaped).toBe(1);
    expect(docker.getContainer).toHaveBeenCalledWith("docker-crashed-create");
    expect(container.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
  });

  it("closes the prior instance though it failed to remove a fresh rowless child of it", async () => {
    const prior = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, container } = mockDockerFacade();
    const child = containerInfoStub("docker-rowless-child", {
      [LABEL_MANAGED]: "true",
      [LABEL_INSTANCE]: prior.id,
    });
    Object.defineProperty(child, "Created", {
      value: Math.floor(Date.now() / 1000),
      configurable: true,
    });
    docker.listContainers.mockResolvedValue([child]);
    container.kill.mockRejectedValue(Object.assign(new Error("daemon i/o"), { statusCode: 500 }));
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);

    expect(result.orphansReaped).toBe(0);
    expect((await tx((trx) => store.getInstance(trx, prior.id)))?.stoppedAt).toBeInstanceOf(Date);
  });

  it("closes the stale instance rows it targeted, so the orphan pass retries what it could not kill", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, container } = mockDockerFacade();
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-stale-close", {
        [LABEL_MANAGED]: "true",
        [LABEL_INSTANCE]: stale.id,
      }),
    ]);
    container.kill.mockResolvedValue(undefined);
    container.remove.mockResolvedValue(undefined);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    await sandbox.reconcileCrashedInstances(current.id);

    expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).not.toBeNull();
    expect((await tx((trx) => store.getInstance(trx, current.id)))?.stoppedAt).toBeNull();
  });

  it("logs a refused kill, reaps the next container, and still closes the instance", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const insertRow = (dockerId: string) =>
      tx((trx) =>
        store.insertContainer(trx, {
          dockerId,
          parentId: null,
          rootTaskId: "019d0000-0000-7000-8000-00000000c0de",
          depth: 0,
          image: "alpine",
          runtime: "runc",
          labels: {
            [LABEL_MANAGED]: "true",
            [LABEL_INSTANCE]: stale.id,
            "cogmo.root_task": "019d0000-0000-7000-8000-00000000c0de",
            "cogmo.parent": "",
            "cogmo.depth": "0",
          },
          resourceLimits: RESOURCE_LIMITS,
          ttlExpiresAt: new Date(Date.now() + 60_000),
          instanceId: stale.id,
        }),
      );
    const refusedRow = await insertRow("docker-refused");
    const fineRow = await insertRow("docker-fine");

    const { docker } = mockDockerFacade();
    const refused = mock<DockerContainer>();
    refused.kill.mockRejectedValue(Object.assign(new Error("daemon i/o"), { statusCode: 500 }));
    const fine = mock<DockerContainer>();
    fine.kill.mockResolvedValue(undefined);
    fine.remove.mockResolvedValue(undefined);
    docker.getContainer.mockImplementation((id) => (id === "docker-refused" ? refused : fine));
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-refused", { [LABEL_MANAGED]: "true", [LABEL_INSTANCE]: stale.id }),
      containerInfoStub("docker-fine", { [LABEL_MANAGED]: "true", [LABEL_INSTANCE]: stale.id }),
    ]);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);

    expect(result.orphansReaped).toBe(1);
    expect(refused.remove).not.toHaveBeenCalled();
    expect(fine.remove).toHaveBeenCalledWith({
      force: true,
      v: true,
      abortSignal: expect.any(AbortSignal),
    });
    expect((await tx((trx) => store.getContainer(trx, refusedRow.id)))?.status).toBe("starting");
    const reaped = await tx((trx) => store.getContainer(trx, fineRow.id));
    expect(reaped?.status).toBe("reaped");
    expect(reaped?.reapedReason).toBe("crash_reconcile");
    expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).not.toBeNull();
  });

  it("skips listContainers entirely when no peer instance rows exist", async () => {
    // No peers → no daemon round-trip.
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();

    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    docker.listContainers.mockClear();
    const result = await sandbox.reconcileCrashedInstances(current.id);
    expect(result.orphansReaped).toBe(0);
    expect(docker.listContainers).not.toHaveBeenCalled();
  });
});

describe("LocalDockerSandboxClient — ensureImagePresent (first-boot image pull)", () => {
  it("inspect succeeds → no pull, returns silently", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();
    const image = mock<DockerImage>();
    image.inspect.mockResolvedValue({ Id: "sha256:abc" });
    docker.getImage.mockReturnValue(image);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await sandbox.ensureImagePresent("alpine:3.20");

    expect(image.inspect).toHaveBeenCalledOnce();
    expect(docker.pull).not.toHaveBeenCalled();
  });

  it("inspect 404 → pulls + waits for followProgress to complete", async () => {
    const { PassThrough } = await import("node:stream");
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();
    const image = mock<DockerImage>();
    image.inspect.mockRejectedValue(Object.assign(new Error("no such image"), { statusCode: 404 }));
    docker.getImage.mockReturnValue(image);
    // Real `PassThrough` is a `NodeJS.ReadableStream` — supervisor passes
    // it opaquely to modem.followProgress and awaits the completion callback.
    docker.pull.mockResolvedValue(new PassThrough());
    docker.modem.followProgress.mockImplementation((_stream, cb) => {
      cb(null); // success
    });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    const signal = new AbortController().signal;
    await sandbox.ensureImagePresent("alpine:3.20", signal);

    expect(docker.pull).toHaveBeenCalledWith("alpine:3.20", { abortSignal: signal });
    expect(docker.modem.followProgress).toHaveBeenCalledOnce();
  });

  it("inspect non-404 error → propagates (caller decides retry vs surface)", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();
    const image = mock<DockerImage>();
    image.inspect.mockRejectedValue(Object.assign(new Error("ECONNREFUSED"), { statusCode: 500 }));
    docker.getImage.mockReturnValue(image);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(sandbox.ensureImagePresent("alpine")).rejects.toThrow(/ECONNREFUSED/);
  });

  it("followProgress callback error → ensureImagePresent rejects", async () => {
    // A pull that starts but fails mid-stream (network blip, disk full)
    // must surface as a rejected promise; the supervisor mustn't return
    // success while the image is half-pulled.
    const { PassThrough } = await import("node:stream");
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker } = mockDockerFacade();
    const image = mock<DockerImage>();
    image.inspect.mockRejectedValue(Object.assign(new Error("no such image"), { statusCode: 404 }));
    docker.getImage.mockReturnValue(image);
    docker.pull.mockResolvedValue(new PassThrough());
    docker.modem.followProgress.mockImplementation((_stream, cb) => {
      cb(new Error("pull aborted: disk full"));
    });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(sandbox.ensureImagePresent("alpine")).rejects.toThrow(/disk full/);
  });
});

describe("LocalDockerSandboxClient — networks and volumes", () => {
  const TASK_ID = "019d0000-0000-7000-8000-00000000f00e";

  /**
   * A daemon holding `volumes`, whose network and volume calls, and container
   * removals, are logged in `order` in the sequence they reach it. A removal
   * named in `failRemove` (`network:<id>` or `volume:<name>`) is refused
   * with its status code instead.
   */
  function objectDaemon(
    volumes: Array<{ Name: string; Labels: Record<string, string> }>,
    failRemove: ReadonlyMap<string, number> = new Map(),
  ) {
    const { docker, container } = mockDockerFacade();
    const order: string[] = [];
    container.kill.mockResolvedValue(undefined);
    container.remove.mockImplementation(async () => {
      order.push("container");
    });
    // A reap's lookup by id finds every network; a test's own listing replaces this.
    docker.listNetworks.mockImplementation(async (listing) => {
      const byId = typeof listing?.filters === "object" ? listing.filters.id : undefined;
      return (byId ?? []).map((id) => ({ Id: id, Created: new Date(0).toISOString(), Labels: {} }));
    });
    docker.getNetwork.mockImplementation((id: string) => {
      const network = mock<ReturnType<DockerFacade["getNetwork"]>>();
      network.remove.mockImplementation(async () => {
        refuse(`network:${id}`);
        order.push(`network:${id}`);
      });
      return network;
    });
    docker.getVolume.mockImplementation((name: string) => {
      const volume = mock<ReturnType<DockerFacade["getVolume"]>>();
      volume.inspect.mockImplementation(async () => {
        const found = volumes.find((v) => v.Name === name);
        if (found === undefined) throw Object.assign(new Error("gone"), { statusCode: 404 });
        return { ...found, CreatedAt: new Date(0).toISOString() };
      });
      volume.remove.mockImplementation(async () => {
        refuse(`volume:${name}`);
        order.push(`volume:${name}`);
      });
      return volume;
    });
    const refuse = (key: string): void => {
      const statusCode = failRemove.get(key);
      if (statusCode !== undefined) {
        throw Object.assign(new Error(`refused ${statusCode}`), { statusCode });
      }
    };
    return { docker, container, order };
  }

  function objectLabels(instanceId: string): Record<string, string> {
    return {
      [LABEL_MANAGED]: "true",
      [LABEL_INSTANCE]: instanceId,
      "cogmo.root_task": TASK_ID,
    };
  }

  function objectRow(dockerId: string, instanceId: string) {
    return {
      dockerId,
      parentId: null,
      rootTaskId: TASK_ID,
      depth: 1,
      labels: objectLabels(instanceId),
      ttlExpiresAt: new Date(Date.now() + 60_000),
      instanceId,
    };
  }

  it("the cascade reaps the task's networks and volumes after its containers", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, order } = objectDaemon([{ Name: "vol-task", Labels: objectLabels(inst.id) }]);
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-task",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: objectLabels(inst.id),
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId: inst.id,
      }),
    );
    const net = await tx((trx) => store.insertNetwork(trx, objectRow("net-task", inst.id)));
    const vol = await tx((trx) => store.insertVolume(trx, objectRow("vol-task", inst.id)));
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await sandbox.deleteByTaskId(TASK_ID);

    expect(order).toEqual(["container", "network:net-task", "volume:vol-task"]);
    expect(await tx((trx) => store.getNetwork(trx, net.id))).toMatchObject({
      status: "reaped",
      reapedReason: "cascade",
    });
    expect(await tx((trx) => store.getVolume(trx, vol.id))).toMatchObject({
      status: "reaped",
      reapedReason: "cascade",
    });
  });

  it("a teardown whose fence refuses from the start touches neither the proxy nor the daemon", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, order } = objectDaemon([]);
    await tx((trx) => store.insertNetwork(trx, objectRow("net-task", inst.id)));
    const proxy = mock<CogmoSocketProxy>();
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      proxy,
    });
    const lost = new Error("the task is another run's");
    const refuse = () => Promise.reject(lost);

    await expect(sandbox.deleteByTaskId(TASK_ID, { runInTx: refuse, check: refuse })).rejects.toBe(
      lost,
    );

    expect(proxy.unregisterTask).not.toHaveBeenCalled();
    expect(order).toEqual([]);
  });

  it("reconcile removes the networks and volumes labelled with another open instance and reaps their rows", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, order } = objectDaemon([
      { Name: "vol-stale", Labels: objectLabels(stale.id) },
      { Name: "vol-current", Labels: objectLabels(current.id) },
    ]);
    docker.listNetworks.mockResolvedValue([
      { Id: "net-stale", Created: new Date().toISOString(), Labels: objectLabels(stale.id) },
      { Id: "net-current", Created: new Date().toISOString(), Labels: objectLabels(current.id) },
    ]);
    docker.listVolumes.mockResolvedValue({
      Volumes: [
        { Name: "vol-stale", Labels: objectLabels(stale.id) },
        { Name: "vol-current", Labels: objectLabels(current.id) },
      ],
    });
    const net = await tx((trx) => store.insertNetwork(trx, objectRow("net-stale", stale.id)));
    const vol = await tx((trx) => store.insertVolume(trx, objectRow("vol-stale", stale.id)));
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);

    expect(order).toEqual(["network:net-stale", "volume:vol-stale"]);
    expect(result.orphansReaped).toBe(2);
    expect(await tx((trx) => store.getNetwork(trx, net.id))).toMatchObject({
      status: "reaped",
      reapedReason: "crash_reconcile",
    });
    expect(await tx((trx) => store.getVolume(trx, vol.id))).toMatchObject({
      status: "reaped",
      reapedReason: "crash_reconcile",
    });
  });

  it("the cascade waits for a busy volume name, then re-reads the row under it", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, order } = objectDaemon([{ Name: "vol-held", Labels: objectLabels(inst.id) }]);
    const vol = await tx((trx) => store.insertVolume(trx, objectRow("vol-held", inst.id)));
    const volumeNameLock = new InMemoryVolumeNameLock();
    const holding = Promise.withResolvers<void>();
    const held = volumeNameLock.withName("vol-held", { waitMs: 0 }, async () => {
      // The holder, a proxy `DELETE`, reaps the row before it releases.
      await holding.promise;
      await tx((trx) =>
        store.transitionVolumeStatus(trx, { id: vol.id, reason: "removed_by_task" }),
      );
    });
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      volumeNameLock,
    });

    const deleting = sandbox.deleteByTaskId(TASK_ID);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(order).toEqual([]);
    holding.resolve();
    await Promise.all([held, deleting]);

    expect(order).toEqual([]);
    expect(await tx((trx) => store.getVolume(trx, vol.id))).toMatchObject({
      status: "reaped",
      reapedReason: "removed_by_task",
    });
  });

  it("reconcile leaves a volume whose name stays busy to the orphan pass", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, order } = objectDaemon([{ Name: "vol-busy", Labels: objectLabels(stale.id) }]);
    docker.listVolumes.mockResolvedValue({
      Volumes: [{ Name: "vol-busy", Labels: objectLabels(stale.id) }],
    });
    const busy = mock<VolumeNameLock>();
    busy.withName.mockResolvedValue(err({ kind: "timed_out", name: "vol-busy" }));
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock: busy,
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);

    expect(busy.withName).toHaveBeenCalledWith("vol-busy", { waitMs: 5_000 }, expect.any(Function));
    expect(order).toEqual([]);
    expect(result.orphansReaped).toBe(0);
    expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).toBeInstanceOf(Date);
  });

  it("reconcile counts a listed network no longer there by its id as 0, removes nothing and moves its row to gone", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, order } = objectDaemon([]);
    const listing = [
      {
        Id: "net-absent-rowless",
        Created: new Date().toISOString(),
        Labels: objectLabels(stale.id),
      },
      { Id: "net-absent-row", Created: new Date().toISOString(), Labels: objectLabels(stale.id) },
    ];
    // Both are listed, and neither is there by its id by the time it is reaped.
    docker.listNetworks.mockImplementation(async (opts) =>
      typeof opts?.filters === "object" && opts.filters.id !== undefined ? [] : listing,
    );
    const net = await tx((trx) => store.insertNetwork(trx, objectRow("net-absent-row", stale.id)));
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock: new InMemoryVolumeNameLock(),
    });

    const result = await sandbox.reconcileCrashedInstances(current.id);

    expect(result.orphansReaped).toBe(0);
    expect(order).toEqual([]);
    expect(await tx((trx) => store.getNetwork(trx, net.id))).toMatchObject({
      status: "reaped",
      reapedReason: "gone",
    });
  });

  it("reconcile leaves a listed volume whose re-inspect is no longer managed", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    // The re-inspect finds the name holding a volume without `cogmo.managed`.
    const { docker, order } = objectDaemon([
      { Name: "vol-replaced", Labels: { [LABEL_INSTANCE]: stale.id } },
    ]);
    docker.listVolumes.mockResolvedValue({
      Volumes: [{ Name: "vol-replaced", Labels: objectLabels(stale.id) }],
    });
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock: new InMemoryVolumeNameLock(),
    });

    await sandbox.reconcileCrashedInstances(current.id);

    expect(order).toEqual([]);
  });

  it("reconcile logs a network row lookup the store fails, reaps the next network and still closes its instances", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, order } = objectDaemon([]);
    docker.listNetworks.mockResolvedValue([
      { Id: "net-lookup-fails", Created: new Date().toISOString(), Labels: objectLabels(stale.id) },
      { Id: "net-next", Created: new Date().toISOString(), Labels: objectLabels(stale.id) },
    ]);
    const lookup = vi.spyOn(store, "getNetworkByDockerId");
    lookup.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { code: "57P01" }));
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock: new InMemoryVolumeNameLock(),
    });

    try {
      await sandbox.reconcileCrashedInstances(current.id);
    } finally {
      lookup.mockRestore();
    }

    expect(order).toEqual(["network:net-next"]);
    expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).toBeInstanceOf(Date);
  });

  it.each([
    ["a network in use", "network:net-task", 403],
    ["a network remove failing", "network:net-task", 500],
    ["a volume in use", "volume:vol-task", 409],
    ["a volume remove failing", "volume:vol-task", 500],
  ])(
    "the cascade leaves %s created and goes on to the rest",
    async (_label, refused, statusCode) => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const { docker, order } = objectDaemon(
        [{ Name: "vol-task", Labels: objectLabels(inst.id) }],
        new Map([[refused, statusCode]]),
      );
      const net = await tx((trx) => store.insertNetwork(trx, objectRow("net-task", inst.id)));
      const vol = await tx((trx) => store.insertVolume(trx, objectRow("vol-task", inst.id)));
      const sandbox = await LocalDockerSandboxClient.create({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker,
        store,
        runInTx: tx,
        instanceId: inst.id,
      });

      await sandbox.deleteByTaskId(TASK_ID);

      expect(order).toEqual(
        ["network:net-task", "volume:vol-task"].filter((call) => call !== refused),
      );
      const statuses = {
        "network:net-task": (await tx((trx) => store.getNetwork(trx, net.id)))?.status,
        "volume:vol-task": (await tx((trx) => store.getVolume(trx, vol.id)))?.status,
      };
      expect(statuses).toEqual({
        "network:net-task": refused === "network:net-task" ? "created" : "reaped",
        "volume:vol-task": refused === "volume:vol-task" ? "created" : "reaped",
      });
    },
  );

  async function taskWithObjects(instanceId: string) {
    await tx((trx) =>
      store.insertContainer(trx, {
        dockerId: "docker-task",
        parentId: null,
        rootTaskId: TASK_ID,
        depth: 0,
        image: "alpine",
        runtime: "runc",
        labels: objectLabels(instanceId),
        resourceLimits: RESOURCE_LIMITS,
        ttlExpiresAt: new Date(Date.now() + 60_000),
        instanceId,
      }),
    );
    const net = await tx((trx) => store.insertNetwork(trx, objectRow("net-task", instanceId)));
    const vol = await tx((trx) => store.insertVolume(trx, objectRow("vol-task", instanceId)));
    return { net, vol };
  }

  it("the cascade reaps the networks and volumes after a container it failed to remove, then rejects with the daemon's error", async () => {
    const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const { docker, container, order } = objectDaemon([
      { Name: "vol-task", Labels: objectLabels(inst.id) },
    ]);
    const refused = Object.assign(new Error("remove refused"), { statusCode: 500 });
    container.remove.mockRejectedValue(refused);
    const { net, vol } = await taskWithObjects(inst.id);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
    });

    await expect(sandbox.deleteByTaskId(TASK_ID)).rejects.toBe(refused);

    expect(order).toEqual(["network:net-task", "volume:vol-task"]);
    expect((await tx((trx) => store.getNetwork(trx, net.id)))?.status).toBe("reaped");
    expect((await tx((trx) => store.getVolume(trx, vol.id)))?.status).toBe("reaped");
  });

  it.each([
    ["network", "listNetworksForTask", "volume:vol-task"],
    ["volume", "listVolumesForTask", "network:net-task"],
  ] as const)(
    "the cascade logs a failed read of the task's %s rows, reaps the other kind, then rejects",
    async (_kind, read, reaped) => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const { docker, order } = objectDaemon([{ Name: "vol-task", Labels: objectLabels(inst.id) }]);
      await taskWithObjects(inst.id);
      const failing = vi.spyOn(store, read);
      failing.mockRejectedValueOnce(Object.assign(new Error("connection lost"), { code: "57P01" }));
      const sandbox = await LocalDockerSandboxClient.create({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker,
        store,
        runInTx: tx,
        instanceId: inst.id,
      });

      try {
        await expect(sandbox.deleteByTaskId(TASK_ID)).rejects.toThrow();
      } finally {
        failing.mockRestore();
      }

      expect(order).toEqual(["container", reaped]);
    },
  );

  it("reconcile takes a volume listing whose Volumes is null as none and still closes its instances", async () => {
    const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker } = objectDaemon([]);
    docker.listVolumes.mockResolvedValue({ Volumes: null });
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock: new InMemoryVolumeNameLock(),
    });

    await sandbox.reconcileCrashedInstances(current.id);

    expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).toBeInstanceOf(Date);
  });

  it.each([
    ["networks", "volume:vol-stale"],
    ["volumes", "network:net-stale"],
  ])(
    "reconcile logs a failed %s listing, reaps the rest and still closes its instances",
    async (failing, reaped) => {
      const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
      const { docker, order } = objectDaemon([
        { Name: "vol-stale", Labels: objectLabels(stale.id) },
      ]);
      docker.listNetworks.mockResolvedValue([
        { Id: "net-stale", Created: new Date().toISOString(), Labels: objectLabels(stale.id) },
      ]);
      docker.listVolumes.mockResolvedValue({
        Volumes: [{ Name: "vol-stale", Labels: objectLabels(stale.id) }],
      });
      if (failing === "networks") docker.listNetworks.mockRejectedValue(new Error("daemon down"));
      else docker.listVolumes.mockRejectedValue(new Error("daemon down"));
      const sandbox = await LocalDockerSandboxClient.create({
        docker,
        store,
        runInTx: tx,
        instanceId: current.id,
        volumeNameLock: new InMemoryVolumeNameLock(),
      });

      const result = await sandbox.reconcileCrashedInstances(current.id);

      expect(order).toEqual([reaped]);
      expect(result.orphansReaped).toBe(1);
      expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).toBeInstanceOf(Date);
    },
  );

  describe("a container call the daemon never answers", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("the cascade cuts a kill off at 30 seconds, reaps the networks and volumes, then rejects, the container row left live", async () => {
      const inst = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const { docker, container, order } = objectDaemon([
        { Name: "vol-task", Labels: objectLabels(inst.id) },
      ]);
      const hung = hungDaemonCall();
      container.kill.mockImplementation(hung.call);
      const { net, vol } = await taskWithObjects(inst.id);
      const sandbox = await LocalDockerSandboxClient.create({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker,
        store,
        runInTx: tx,
        instanceId: inst.id,
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fakeAbortSignalTimeout();

      const deleting = sandbox.deleteByTaskId(TASK_ID).catch((e: unknown) => e);
      await hung.reached;
      await vi.advanceTimersByTimeAsync(30_000);

      expect(await deleting).toMatchObject({ name: "TimeoutError" });
      expect(order).toEqual(["network:net-task", "volume:vol-task"]);
      expect((await tx((trx) => store.getNetwork(trx, net.id)))?.status).toBe("reaped");
      expect((await tx((trx) => store.getVolume(trx, vol.id)))?.status).toBe("reaped");
      const rows = await tx((trx) => store.listContainersForTask(trx, TASK_ID));
      expect(rows.map((row) => row.status)).toEqual(["starting"]);
    });

    it("reconcile cuts the container listing off at 30 seconds and leaves an open peer's unattached network, volume and instance row", async () => {
      const stale = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
      const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
      const { docker, order } = objectDaemon([
        { Name: "vol-stale", Labels: objectLabels(stale.id) },
      ]);
      const hung = hungDaemonCall();
      docker.listContainers.mockImplementation(hung.call);
      docker.listNetworks.mockResolvedValue([
        { Id: "net-stale", Created: new Date().toISOString(), Labels: objectLabels(stale.id) },
      ]);
      docker.listVolumes.mockResolvedValue({
        Volumes: [{ Name: "vol-stale", Labels: objectLabels(stale.id) }],
      });
      const sandbox = await LocalDockerSandboxClient.create({
        docker,
        store,
        runInTx: tx,
        instanceId: current.id,
        volumeNameLock: new InMemoryVolumeNameLock(),
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      fakeAbortSignalTimeout();

      const reconciling = sandbox.reconcileCrashedInstances(current.id);
      await hung.reached;
      await vi.advanceTimersByTimeAsync(30_000);

      expect((await reconciling).orphansReaped).toBe(0);
      expect(order).toEqual([]);
      expect((await tx((trx) => store.getInstance(trx, stale.id)))?.stoppedAt).toBeNull();
    });
  });

  it("after a failed reconcile listing, the orphan pass leaves another open instance's containers running", async () => {
    const peer = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
    const current = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 2 }));
    const { docker, container, order } = objectDaemon([]);
    await taskWithObjects(peer.id);
    docker.listContainers.mockRejectedValueOnce(new Error("daemon down"));
    const volumeNameLock = new InMemoryVolumeNameLock();
    const sandbox = await LocalDockerSandboxClient.create({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock,
    });
    await sandbox.reconcileCrashedInstances(current.id);
    docker.listContainers.mockResolvedValue([
      containerInfoStub("docker-task", objectLabels(peer.id)),
    ]);

    const tick = await runReap({
      docker,
      store,
      runInTx: tx,
      instanceId: current.id,
      volumeNameLock,
      socketDir: join(tmpdir(), "cogmo-no-sockets"),
    });

    expect(tick.orphansReaped).toBe(0);
    expect(container.kill).not.toHaveBeenCalled();
    expect(order).not.toContain("container");
    const rows = await tx((trx) => store.listContainersForTask(trx, TASK_ID));
    expect(rows.map((row) => row.status)).toEqual(["starting"]);
  });
});
