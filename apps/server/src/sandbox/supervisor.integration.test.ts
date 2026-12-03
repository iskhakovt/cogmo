/// <reference path="../../test/vitest.d.ts" />

import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import Docker from "dockerode";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import type { Transactor } from "../db/index.js";
import { expectDefined } from "../test/assertions.js";
import { requestOverSocket } from "../test/fake-docker-daemon.js";
import { createTestDatabase } from "../test/pglite.js";
import { sessionNetwork } from "../test/session-network.js";
import { CogmoSocketProxy, LocalDockerSandboxClient } from "./index.js";
import { LABEL_INSTANCE, LABEL_MANAGED, LABEL_ROOT_TASK } from "./labels.js";
import { runReap } from "./reaper.js";
import { DrizzleSandboxStore } from "./store/index.js";
import { storeChildContainers } from "./store-child-containers.js";
import { storeContainerRows } from "./store-container-rows.js";
import { storeTaskNetworks } from "./store-task-networks.js";
import { storeTaskVolumes } from "./store-task-volumes.js";
import type { ResourceLimits } from "./types.js";
import { InMemoryVolumeNameLock } from "./volume-name-lock.js";

// Tiny image with /bin/sleep + sh + echo. Pulled once, cached on the host.
const TEST_IMAGE =
  "mirror.gcr.io/library/alpine:3.24.2@sha256:294b683cb724975bec92580e1e685676bd4b50bda910ddb8c51d4cabeaec77e6";

// `/bin/sh` is dash here, as in the devbase (Ubuntu) and skills (Debian) images.
const DASH_IMAGE =
  "mirror.gcr.io/library/debian:trixie-slim@sha256:a99cfc517144bc59b1978475ec53b46ecabec7e43635402ee5b77cc54cd1b20a";

// Slice 1 integration runs against runc (no sysbox required on dev machines).
// Sysbox-specific path is exercised in slice 1.0h on GHA ubuntu-24.04.
const RUNTIME = "runc";

const RESOURCE_LIMITS: ResourceLimits = {
  cpus: 0.5,
  memory_bytes: 256 * 1024 * 1024,
  pids: 64,
};

let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSandboxStore;
let docker: Docker;
let workspaceTmp: string;
const homeVolumes: string[] = [];
const sandboxes: LocalDockerSandboxClient[] = [];
/**
 * Instance ids this test file created — used to scope `afterEach` cleanup
 * so a failing test only deletes containers tagged with one of these
 * instance ids, never containers from other test files running in parallel.
 */
const testFileInstanceIds: string[] = [];

beforeAll(async () => {
  ({ tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
  docker = new Docker();
  workspaceTmp = mkdtempSync(join(tmpdir(), "cogmo-sandbox-it-"));
  // A session's root has no `DAC_OVERRIDE`, and under a rootful daemon it
  // does not own this directory, so only the mode lets it in.
  chmodSync(workspaceTmp, 0o755);
  writeFileSync(join(workspaceTmp, "marker.txt"), "hello-from-host");

  // Pull alpine if not already present. Skip the test suite with a clear
  // message if Docker isn't reachable.
  try {
    await docker.ping();
  } catch (err) {
    throw new Error(
      `Docker daemon unreachable — sandbox integration tests require Docker. ${(err as Error).message}`,
    );
  }
  for (const image of [TEST_IMAGE, DASH_IMAGE]) {
    const stream = await docker.pull(image);
    await new Promise<void>((resolve, reject) => {
      docker.modem.followProgress(stream, (err) => (err ? reject(err) : resolve()));
    });
  }
}, 120_000);

afterEach(async () => {
  // Belt-and-suspenders: remove containers tagged with any instance id
  // this test file created. Scoped (not cogmo.managed=true alone) so we
  // never clobber containers created by other integration test files
  // running in parallel.
  for (const instanceId of testFileInstanceIds) {
    const leftover = await docker.listContainers({
      all: true,
      filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${instanceId}`] },
    });
    for (const c of leftover) {
      await docker
        .getContainer(c.Id)
        .remove({ force: true })
        .catch(() => {});
    }
  }
});

afterAll(async () => {
  for (const s of sandboxes) await s.shutdown();
  for (const v of homeVolumes) {
    await docker
      .getVolume(v)
      .remove({ force: true })
      .catch(() => {});
  }
  rmSync(workspaceTmp, { recursive: true, force: true });
  await close();
});

async function bootSandbox(): Promise<{ sandbox: LocalDockerSandboxClient; instanceId: string }> {
  const inst = await tx((trx) =>
    store.insertInstance(trx, { host: "test-host", pid: process.pid }),
  );
  testFileInstanceIds.push(inst.id);
  const sandbox = await LocalDockerSandboxClient.create({
    volumeNameLock: new InMemoryVolumeNameLock(),
    docker,
    store,
    runInTx: tx,
    runtime: RUNTIME,
    instanceId: inst.id,
  });
  sandboxes.push(sandbox);
  return { sandbox, instanceId: inst.id };
}

/** The daemon socket dockerode dials: `DOCKER_HOST`'s, or Docker's default. */
function daemonSocketPath(): string {
  const host = process.env.DOCKER_HOST;
  if (host === undefined || host === "") return "/var/run/docker.sock";
  if (!host.startsWith("unix://"))
    throw new Error(`a Unix-socket DOCKER_HOST is needed, not ${host}`);
  return host.slice("unix://".length);
}

/**
 * `docker`, listing only the containers, networks and volumes labelled with
 * `instanceId`: a reaper tick here would otherwise take those of every other
 * file and session on the daemon for orphans of this file's database. A
 * network listing by `id`, a reap's lookup of one network, passes through.
 */
function listingOnly(docker: Docker, instanceId: string): Docker {
  const filters = { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${instanceId}`] };
  return new Proxy(docker, {
    get(target, key, receiver) {
      if (key === "listContainers") {
        return (opts: Docker.ContainerListOptions) => target.listContainers({ ...opts, filters });
      }
      if (key === "listNetworks") {
        return (opts: Docker.NetworkListOptions) =>
          typeof opts.filters === "object" && opts.filters.id !== undefined
            ? target.listNetworks(opts)
            : target.listNetworks({ ...opts, filters });
      }
      if (key === "listVolumes") {
        return (opts: Docker.VolumeListOptions) => target.listVolumes({ ...opts, filters });
      }
      return Reflect.get(target, key, receiver);
    },
  });
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readToEnd(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}

/** The `/bin/sh`s the exec wrapper and its kill run under. */
const SHELLS = [
  { sh: "busybox", image: TEST_IMAGE, taskDigit: 1 },
  { sh: "dash", image: DASH_IMAGE, taskDigit: 2 },
] as const;

for (const { sh, image, taskDigit } of SHELLS) {
  describe(`LocalDockerSandboxClient exec teardown (real Docker, runc runtime, ${sh})`, () => {
    type Session = Awaited<ReturnType<LocalDockerSandboxClient["create"]>>;

    async function withSession(n: number, body: (session: Session) => Promise<void>) {
      const { sandbox } = await bootSandbox();
      const taskId = `019d0000-0000-7000-8000-0000000${taskDigit}d1${n}0`;
      const session = await sandbox.create({
        taskId,
        image,
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "bridge",
        dockerSocket: true,
      });
      try {
        await body(session);
      } finally {
        await sandbox.deleteByTaskId(taskId);
      }
    }

    /** How many of the command's two `sleep`s are still running (`ps` is not in every image). */
    async function runningSleeps(session: Session): Promise<number> {
      const listing = await session.exec([
        "sh",
        "-c",
        `for p in /proc/[0-9]*; do tr '\\0' ' ' < "$p/cmdline" 2>/dev/null; echo; done | grep -cE '^sleep 30[01] $' || true`,
      ]);
      return Number(listing.stdout.trim());
    }

    const settleBy = [
      { how: "dispose()", opts: {}, n: 5 },
      { how: "the total deadline", opts: { timeoutMs: 1_500 }, n: 6 },
    ] as const;

    for (const { how, opts, n } of settleBy) {
      it(`stops the command and its children once ${how} settles the exec`, async () => {
        await withSession(n, async (session) => {
          const handle = await session.execStreaming(["sh", "-c", "sleep 300 & sleep 301"], opts);
          await expect.poll(() => runningSleeps(session), { timeout: 5_000 }).toBe(2);

          if (how === "dispose()") await handle.dispose();
          const exited = await handle.exited;
          expect(exited.isErr() && exited.error.kind).toBe(
            how === "dispose()" ? "disposed" : "timed_out",
          );
          // `dispose()` resolves once the teardown has run.
          await handle.dispose();

          expect(await runningSleeps(session)).toBe(0);
        });
      }, 30_000);
    }

    it("keeps the command's exit status and leaves no group file behind", async () => {
      await withSession(7, async (session) => {
        const result = await session.exec(["sh", "-c", "echo out; exit 3"]);
        expect(result).toMatchObject({ stdout: "out\n", exitCode: 3 });
        const left = await session.exec(["sh", "-c", "ls /tmp | grep -c '^cogmo-exec-' || true"]);
        // Only the listing exec's own file, which it removes once it exits.
        expect(left.stdout.trim()).toBe("1");
      });
    }, 30_000);

    it("adds nothing to the command's output when it cannot record its group", async () => {
      await withSession(8, async (session) => {
        await session.exec(["chmod", "0755", "/tmp"]);
        const result = await session.exec(["sh", "-c", "echo out"], { user: "nobody" });
        expect(result).toMatchObject({ stdout: "out\n", stderr: "", exitCode: 0 });
      });
    }, 30_000);
  });
}

describe("LocalDockerSandboxClient (real Docker, runc runtime)", () => {
  it("healthCheck passes when the configured runtime is registered", async () => {
    const { sandbox } = await bootSandbox();
    const result = await sandbox.healthCheck();
    expect(result.ok).toBe(true);
    expect(result.runtime).toBe("runc");
  });

  it("creates a none session with no interface but loopback, and a bridge one with a route out", async () => {
    const { sandbox } = await bootSandbox();
    const networkOf = async (network: "none" | "bridge", taskId: string) => {
      const handle = await sandbox.create({
        taskId,
        image: TEST_IMAGE,
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network,
        dockerSocket: false,
      });
      try {
        const inspected = await docker.getContainer(handle.state.dockerId).inspect();
        expect(inspected.HostConfig.NetworkMode).toBe(network);
        return await sessionNetwork(handle);
      } finally {
        await sandbox.deleteByTaskId(taskId);
      }
    };

    expect(await networkOf("none", "019d0000-0000-7000-8000-0000000000e1")).toEqual({
      interfaces: ["lo"],
      defaultRoute: false,
    });
    expect(await networkOf("bridge", "019d0000-0000-7000-8000-0000000000e2")).toMatchObject({
      defaultRoute: true,
    });
  });

  it("create applies labels, runtime, binds, and resource caps", async () => {
    const { sandbox, instanceId } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-000000000abc";

    const handle = await sandbox.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    expect(handle.state.dockerId).toBeTruthy();
    expect(handle.state.containerRowId).toBeTruthy();

    // Daemon-side verification.
    const inspected = await docker.getContainer(handle.state.dockerId).inspect();
    expect(inspected.State.Status).toBe("running");
    expect(inspected.Config.Labels?.[LABEL_MANAGED]).toBe("true");
    expect(inspected.Config.Labels?.[LABEL_INSTANCE]).toBe(instanceId);
    expect(inspected.Config.Labels?.[LABEL_ROOT_TASK]).toBe(taskId);
    expect(inspected.HostConfig.Runtime).toBe("runc");
    expect(inspected.HostConfig.Binds).toContain(`${workspaceTmp}:/workspace`);
    expect(inspected.HostConfig.NanoCpus).toBe(500_000_000);
    expect(inspected.HostConfig.Memory).toBe(256 * 1024 * 1024);
    expect(inspected.HostConfig.PidsLimit).toBe(64);
    expect(inspected.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
    expect(inspected.HostConfig.CapDrop).toEqual(["ALL"]);

    // Cogmo-side verification.
    const row = await tx((trx) => store.getContainerByDockerId(trx, handle.state.dockerId));
    expect(row?.status).toBe("running");
    expect(row?.startedAt).toBeInstanceOf(Date);

    await sandbox.deleteByTaskId(taskId);
  });

  it("runs a session with no capabilities and no-new-privileges, so a setuid binary gains nothing", async () => {
    const { sandbox } = await bootSandbox();
    const taskId = "019d0000-0000-7000-8000-000000006666";
    const session = await sandbox.create({
      taskId,
      image: DASH_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "none",
      dockerSocket: false,
    });
    try {
      const status = await session.exec([
        "sh",
        "-c",
        "grep -E '^(CapEff|NoNewPrivs):' /proc/self/status",
      ]);
      expect(status.stdout).toBe("CapEff:\t0000000000000000\nNoNewPrivs:\t1\n");

      // A root-owned setuid copy of perl (perl-base is in every Debian image).
      const copied = await session.exec([
        "sh",
        "-c",
        "cp /usr/bin/perl /tmp/suidperl && chmod 4755 /tmp/suidperl",
      ]);
      expect(copied.exitCode).toBe(0);
      const euid = await session.exec(["/tmp/suidperl", "-e", "print $>"], { user: "nobody" });
      expect(euid).toMatchObject({ stdout: "65534", exitCode: 0 });
    } finally {
      await sandbox.deleteByTaskId(taskId);
    }
  }, 30_000);

  it("exec runs a command and reports exit code + stdout", async () => {
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-00000000bbbb";

    const handle = await sandbox.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });

    // The bind mount is visible from inside.
    const exec = await handle.execStreaming(["cat", "/workspace/marker.txt"]);
    const out = await readToEnd(exec.stdout);
    const result = await exec.wait();
    expect(out.trim()).toBe("hello-from-host");
    expect(result.exitCode).toBe(0);

    await sandbox.deleteByTaskId(taskId);
  });

  it("exec demultiplexes stdout and stderr separately", async () => {
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-00000000cccc";

    const handle = await sandbox.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });

    const exec = await handle.execStreaming(["sh", "-c", "echo to-out; echo to-err >&2; exit 7"]);
    const [out, err] = await Promise.all([readToEnd(exec.stdout), readToEnd(exec.stderr)]);
    const result = await exec.wait();
    expect(out.trim()).toBe("to-out");
    expect(err.trim()).toBe("to-err");
    expect(result.exitCode).toBe(7);

    await sandbox.deleteByTaskId(taskId);
  });

  it("deleteByTaskId removes the container and marks the row reaped", async () => {
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-00000000dddd";

    const handle = await sandbox.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    await sandbox.deleteByTaskId(taskId);

    await expect(docker.getContainer(handle.state.dockerId).inspect()).rejects.toThrow();
    const row = await tx((trx) => store.getContainerByDockerId(trx, handle.state.dockerId));
    expect(row?.status).toBe("reaped");
  });

  it("deleteByTaskId is idempotent — second call is a no-op", async () => {
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-00000000eeee";

    await sandbox.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    await sandbox.deleteByTaskId(taskId);
    await expect(sandbox.deleteByTaskId(taskId)).resolves.toBeUndefined();
  });

  it("reconcileCrashedInstances reaps containers labelled with a stale instance id", async () => {
    // Stale instance leaves `stopped_at` NULL (the crash signature). Current
    // instance reaps it via `listLiveInstances`.
    const { sandbox: stale } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-00000000ffff";

    const handle = await stale.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });

    const { sandbox: current, instanceId: currentId } = await bootSandbox();
    const result = await current.reconcileCrashedInstances(currentId);
    expect(result.orphansReaped).toBeGreaterThanOrEqual(1);

    await expect(docker.getContainer(handle.state.dockerId).inspect()).rejects.toThrow();
    const row = await tx((trx) => store.getContainerByDockerId(trx, handle.state.dockerId));
    expect(row?.status).toBe("reaped");
  });

  it("inspect (via daemon) returns runtime + status", async () => {
    const { sandbox } = await bootSandbox();
    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-000000001111";

    const handle = await sandbox.create({
      taskId,
      worktree: { type: "host-path", hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    // inspectContainer was removed from the public interface; verify
    // the underlying state by querying the Docker daemon directly.
    const inspected = await docker.getContainer(handle.state.dockerId).inspect();
    expect(inspected.HostConfig.Runtime).toBe("runc");
    expect(["running", "created"]).toContain(inspected.State.Status);
    await sandbox.deleteByTaskId(taskId);
  });
});

describe("LocalDockerSandboxClient with the socket proxy (real Docker, runc runtime)", () => {
  const CreatedSchema = z.object({ Id: z.string() });

  /** A session of `taskId` with a task socket, served by a proxy over the store and the daemon. */
  async function proxiedSession(taskId: string) {
    const socketDir = mkdtempSync(join(tmpdir(), "cogmo-sandbox-proxy-it-"));
    const instance = await tx((trx) =>
      store.insertInstance(trx, { host: "test-host", pid: process.pid }),
    );
    testFileInstanceIds.push(instance.id);
    const proxy = await CogmoSocketProxy.create({
      socketDir,
      hostDockerSocket: daemonSocketPath(),
      containerRows: storeContainerRows({ store, runInTx: tx }),
      childContainers: storeChildContainers({ store, runInTx: tx, docker }),
      taskNetworks: storeTaskNetworks({ store, runInTx: tx, docker }),
      taskVolumes: storeTaskVolumes({ store, runInTx: tx, docker }),
      volumeNameLock: new InMemoryVolumeNameLock(),
      skillsDepsVolume: "cogmo-skills-deps-cache",
    });
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      runtime: RUNTIME,
      instanceId: instance.id,
      proxy,
    });
    sandboxes.push(sandbox);
    const session = await sandbox.create({
      taskId,
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 10 * 60_000),
      network: "bridge",
      dockerSocket: true,
    });
    // The task socket, as the supervisor bind-mounted it into the task container.
    const mounts = (await docker.getContainer(session.state.dockerId).inspect()).Mounts;
    const socket = expectDefined(
      mounts.find((m) => m.Type === "bind" && m.Destination === "/var/run/docker.sock"),
      "the task socket's mount",
    ).Source;
    return { sandbox, session, socket, socketDir, instanceId: instance.id };
  }

  /** Creates and starts a child through the task socket. */
  async function startChild(socket: string): Promise<string> {
    const created = await requestOverSocket(socket, {
      method: "POST",
      path: "/containers/create",
      body: JSON.stringify({ Image: TEST_IMAGE, Cmd: ["sleep", "300"] }),
    });
    expect(created.status, created.body).toBe(201);
    const childId = CreatedSchema.parse(JSON.parse(created.body)).Id;
    const started = await requestOverSocket(socket, {
      method: "POST",
      path: `/containers/${childId}/start`,
    });
    expect(started.status, started.body).toBe(204);
    return childId;
  }

  /** What `cmd` prints to stdout, run by the daemon in `containerId` as the container's user. */
  async function stdoutOf(containerId: string, cmd: string[]): Promise<string> {
    const exec = await docker
      .getContainer(containerId)
      .exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
    const stream = await exec.start({ hijack: true, stdin: false });
    const stdout = new PassThrough();
    stream.on("end", () => stdout.end());
    docker.modem.demuxStream(stream, stdout, new PassThrough());
    return readToEnd(stdout);
  }

  it("records a child created through a task socket, which a reaper tick leaves and the cascade removes", async () => {
    const taskId = "019d0000-0000-7000-8000-000000002222";
    const { sandbox, session, socket, socketDir, instanceId } = await proxiedSession(taskId);
    try {
      const childId = await startChild(socket);

      const row = await tx((trx) => store.getContainerByDockerId(trx, childId));
      expect(row).toMatchObject({
        parentId: session.state.containerRowId,
        rootTaskId: taskId,
        depth: 1,
        status: "running",
        instanceId,
      });
      const child = await docker.getContainer(childId).inspect();
      expect(child.Config.Labels?.["cogmo.parent"]).toBe(session.state.dockerId);
      expect(child.HostConfig.Memory).toBe(RESOURCE_LIMITS.memory_bytes);

      const tick = await runReap({
        volumeNameLock: new InMemoryVolumeNameLock(),
        docker: listingOnly(docker, instanceId),
        store,
        runInTx: tx,
        instanceId,
      });
      expect(tick).toMatchObject({ ttlReaped: 0, orphansReaped: 0, staleMarked: 0 });
      expect((await docker.getContainer(childId).inspect()).State.Status).toBe("running");

      await sandbox.deleteByTaskId(taskId);

      await expect(docker.getContainer(childId).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
      const reaped = await tx((trx) => store.getContainerByDockerId(trx, childId));
      expect(reaped).toMatchObject({ status: "reaped", reapedReason: "cascade" });
    } finally {
      await sandbox.deleteByTaskId(taskId);
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("creates a child on the task's network with the task's volume mounted, both named, which the cascade removes", async () => {
    const taskId = "019d0000-0000-7000-8000-000000003333";
    const { sandbox, socket, socketDir } = await proxiedSession(taskId);
    const suffix = randomUUID().slice(0, 8);
    const networkName = `proxy-it-net-${suffix}`;
    const volumeName = `proxy-it-vol-${suffix}`;
    try {
      const network = await requestOverSocket(socket, {
        method: "POST",
        path: "/networks/create",
        body: JSON.stringify({ Name: networkName }),
      });
      expect(network.status, network.body).toBe(201);
      const networkId = CreatedSchema.parse(JSON.parse(network.body)).Id;
      const volume = await requestOverSocket(socket, {
        method: "POST",
        path: "/volumes/create",
        body: JSON.stringify({ Name: volumeName }),
      });
      expect(volume.status, volume.body).toBe(201);

      const created = await requestOverSocket(socket, {
        method: "POST",
        path: "/containers/create",
        body: JSON.stringify({
          Image: TEST_IMAGE,
          Cmd: ["sleep", "300"],
          HostConfig: { NetworkMode: networkName, Binds: [`${volumeName}:/data:rw`] },
          NetworkingConfig: { EndpointsConfig: { [networkName]: { Aliases: ["db"] } } },
        }),
      });
      expect(created.status, created.body).toBe(201);
      const childId = CreatedSchema.parse(JSON.parse(created.body)).Id;
      const started = await requestOverSocket(socket, {
        method: "POST",
        path: `/containers/${childId}/start`,
      });
      expect(started.status, started.body).toBe(204);

      const child = await docker.getContainer(childId).inspect();
      expect(child.HostConfig.NetworkMode).toBe(networkId);
      expect(child.NetworkSettings.Networks[networkName]?.Aliases).toContain("db");
      expect(child.Mounts).toContainEqual(
        expect.objectContaining({ Type: "volume", Name: volumeName, Destination: "/data" }),
      );

      await sandbox.deleteByTaskId(taskId);

      await expect(docker.getContainer(childId).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(docker.getNetwork(networkId).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
      await expect(docker.getVolume(volumeName).inspect()).rejects.toMatchObject({
        statusCode: 404,
      });
    } finally {
      await sandbox.deleteByTaskId(taskId);
      await docker
        .getNetwork(networkName)
        .remove()
        .catch(() => {});
      await docker
        .getVolume(volumeName)
        .remove({ force: true })
        .catch(() => {});
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("creates a child with no-new-privileges and the child capability set", async () => {
    const taskId = "019d0000-0000-7000-8000-000000004444";
    const { sandbox, socket, socketDir } = await proxiedSession(taskId);
    try {
      const childId = await startChild(socket);
      const child = await docker.getContainer(childId).inspect();
      expect(child.HostConfig.SecurityOpt).toEqual(["no-new-privileges"]);
      expect(child.HostConfig.CapDrop).toEqual(["ALL"]);
      // The daemon stores each added capability with a `CAP_` prefix.
      const added = z.array(z.string()).parse(child.HostConfig.CapAdd);
      expect(added.map((cap) => cap.replace(/^CAP_/, ""))).toEqual([
        "CHOWN",
        "DAC_OVERRIDE",
        "FOWNER",
        "FSETID",
        "KILL",
        "NET_BIND_SERVICE",
        "SETGID",
        "SETUID",
        "SYS_CHROOT",
      ]);
      // The runtime applied them: a root process in the child holds exactly
      // that set (bits 0, 1, 3-7, 10 and 18) and cannot gain more.
      const status = await stdoutOf(childId, [
        "grep",
        "-E",
        "^(CapEff|NoNewPrivs):",
        "/proc/self/status",
      ]);
      expect(status).toBe("CapEff:\t00000000000404fb\nNoNewPrivs:\t1\n");
    } finally {
      await sandbox.deleteByTaskId(taskId);
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("denies an exec into the task's own container that names a user, and allows one into a child", async () => {
    const taskId = "019d0000-0000-7000-8000-000000005555";
    const { sandbox, session, socket, socketDir } = await proxiedSession(taskId);
    try {
      const execAsRoot = (containerId: string) =>
        requestOverSocket(socket, {
          method: "POST",
          path: `/containers/${containerId}/exec`,
          body: JSON.stringify({ Cmd: ["id"], User: "0" }),
        });
      const intoTask = await execAsRoot(session.state.dockerId);
      expect(intoTask.status, intoTask.body).toBe(403);
      expect(JSON.parse(intoTask.body)).toEqual({
        message:
          'User "0" on an exec into the task\'s own container is not allowed by the Cogmo proxy',
      });
      const intoChild = await execAsRoot(await startChild(socket));
      expect(intoChild.status, intoChild.body).toBe(201);
    } finally {
      await sandbox.deleteByTaskId(taskId);
      rmSync(socketDir, { recursive: true, force: true });
    }
  }, 60_000);
});
