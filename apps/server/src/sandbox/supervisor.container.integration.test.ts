/// <reference path="../../test/vitest.d.ts" />

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transactor } from "../db/index.js";
import { createTestDatabase } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import { sessionNetwork } from "../test/session-network.js";
import { LABEL_INSTANCE, LABEL_MANAGED } from "./labels.js";
import { DrizzleSandboxStore } from "./store/index.js";
import { LocalDockerSandboxClient } from "./supervisor.js";
import type { ResourceLimits } from "./types.js";
import { InMemoryVolumeNameLock } from "./volume-name-lock.js";

/**
 * The supervisor in the supported configuration, `runc` on a rootless daemon
 * (design/sandbox.md → Runtime): its containers run under `runc`, and the
 * daemon's user namespace maps container root to a non-root host uid.
 *
 * Runs when `SANDBOX_RUNTIME=runc`, as the Container E2E workflow sets it on
 * its rootless daemon; the main integration job leaves it unset, so this file
 * skips there. `supervisor.integration.test.ts` covers the rest of the
 * lifecycle on any daemon.
 */

const SHOULD_RUN = process.env.SANDBOX_RUNTIME === "runc";
const TEST_IMAGE =
  "mirror.gcr.io/library/alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e";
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
const sandboxes: LocalDockerSandboxClient[] = [];
const homeVolumes: string[] = [];
const testFileInstanceIds: string[] = [];

beforeAll(async () => {
  if (!SHOULD_RUN) return;
  ({ tx, close } = await createTestDatabase());
  store = new DrizzleSandboxStore();
  docker = new Docker();
  workspaceTmp = mkdtempSync(join(tmpdir(), "cogmo-container-it-"));

  const stream = await docker.pull(TEST_IMAGE);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(stream, (err) => (err ? reject(err) : resolve()));
  });
}, 120_000);

afterAll(async () => {
  if (!SHOULD_RUN) return;
  for (const s of sandboxes) await s.shutdown();
  // Scope by `LABEL_INSTANCE` — under parallel forks `LABEL_MANAGED=true`
  // alone also reaches sibling test files' live containers.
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
  for (const v of homeVolumes) {
    await docker
      .getVolume(v)
      .remove({ force: true })
      .catch(() => {});
  }
  rmSync(workspaceTmp, { recursive: true, force: true });
  await close();
});

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

describe.skipIf(!SHOULD_RUN)("LocalDockerSandboxClient (runc on a rootless daemon)", () => {
  it("creates a runc container and inspects with the right runtime", async () => {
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

    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-0000000000aa";

    const handle = await sandbox.create({
      taskId,
      worktree: { hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });

    const inspected = await docker.getContainer(handle.state.dockerId).inspect();
    expect(inspected.HostConfig.Runtime).toBe("runc");
    expect(inspected.Config.Labels?.[LABEL_INSTANCE]).toBe(inst.id);

    await sandbox.deleteByTaskId(taskId);
  });

  it("creates a none session with no interface but loopback", async () => {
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
    const taskId = "019d0000-0000-7000-8000-0000000000ab";

    const handle = await sandbox.create({
      taskId,
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "none",
      dockerSocket: false,
    });

    try {
      const inspected = await docker.getContainer(handle.state.dockerId).inspect();
      expect(inspected.HostConfig.NetworkMode).toBe("none");
      expect(await sessionNetwork(handle)).toEqual({ interfaces: ["lo"], defaultRoute: false });
    } finally {
      await sandbox.deleteByTaskId(taskId);
    }
  });

  it.each([
    { user: "root", uid: "0:0" },
    { user: "an unprivileged uid", uid: "1000:1000" },
  ])("gives a none session, as $user, its egress socket as the one way out", async ({ uid }) => {
    const inst = await tx((trx) =>
      insertSandboxInstance(trx, { host: "test-host", pid: process.pid }),
    );
    testFileInstanceIds.push(inst.id);
    // Not under `tmpdir()`: the socket's path has to fit a Unix address.
    const socketDir = mkdtempSync("/tmp/cogmo-eg-");
    const targetPath = join(socketDir, "target.sock");
    const caBundlePath = join(socketDir, "ca.pem");
    writeFileSync(caBundlePath, "the bundle\n", { mode: 0o444 });
    const target = net.createServer((socket) => {
      socket.on("error", () => undefined);
      socket.once("data", (line) => socket.end(`target got ${String(line)}`));
    });
    target.listen(targetPath);
    await once(target, "listening");
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      instanceId: inst.id,
      socketDir,
    });
    sandboxes.push(sandbox);
    const taskId = randomUUID();

    try {
      const handle = await sandbox.create({
        taskId,
        image: TEST_IMAGE,
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "none",
        dockerSocket: false,
        egressSocket: { targetPath, caBundlePath },
      });
      const sh = (script: string) => handle.exec(["sh", "-c", script], { user: uid });
      // `nc` ends its side with its input, which the acceptor takes as the client gone.
      const ask = () => sh("(echo hello; sleep 1) | nc local:/run/cogmo/egress.sock");

      expect(await ask()).toMatchObject({ exitCode: 0, stdout: "target got hello\n" });
      expect(await sessionNetwork(handle)).toEqual({ interfaces: ["lo"], defaultRoute: false });
      expect(await sh("cat /run/cogmo/egress-ca.pem")).toMatchObject({ stdout: "the bundle\n" });

      for (const attempt of [
        "rm -f /run/cogmo/egress.sock",
        "touch /tmp/other && mv -f /tmp/other /run/cogmo/egress.sock",
        "chmod 0 /run/cogmo/egress.sock",
        "echo other > /run/cogmo/egress-ca.pem",
        "rm -f /run/cogmo/egress-ca.pem",
      ]) {
        expect((await sh(attempt)).exitCode, attempt).not.toBe(0);
      }
      expect(await ask()).toMatchObject({ exitCode: 0, stdout: "target got hello\n" });
    } finally {
      await sandbox.deleteByTaskId(taskId);
      target.close();
      rmSync(socketDir, { recursive: true, force: true });
    }
  });

  it("creates a read-only session, whose exec it can still stop once its writable paths are empty", async () => {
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
    const taskId = randomUUID();

    try {
      const handle = await sandbox.create({
        taskId,
        image: TEST_IMAGE,
        resourceLimits: RESOURCE_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        network: "none",
        dockerSocket: false,
        user: { uid: 0, gid: 0, capabilities: ["SETUID", "SETGID", "KILL"] },
        readOnlyRoot: {
          tmpfs: [{ path: "/tmp", sizeBytes: 1024 * 1024, uid: 0, mode: 0o1777 }],
          execGroups: { path: "/run/cogmo-exec", sizeBytes: 65536, uid: 0, mode: 0o700 },
          shmSizeBytes: 1024 * 1024,
        },
      });
      const sh = async (script: string, user?: string) =>
        (await handle.exec(["sh", "-c", script], user === undefined ? {} : { user })).stdout.trim();

      expect(await sh("touch /x 2>&1 || true")).toContain("Read-only file system");
      expect(await sh("stat -c '%a %u' /tmp /dev/shm /run/cogmo-exec")).toBe(
        "1777 0\n1777 0\n700 0",
      );
      expect(await sh("grep CapEff /proc/self/status")).toMatch(/00000000000000e0$/);
      expect(await sh("grep CapEff /proc/self/status", "1000:1000")).toMatch(/0{16}$/);
      expect(await sh("ls /run/cogmo-exec 2>&1 || true", "1000:1000")).toContain("denied");
      await sh("head -c 2000000 /dev/zero > /tmp/full");
      expect(await sh("stat -c %s /tmp/full")).toBe(String(1024 * 1024));

      const running = await handle.execStreaming(["sleep", "300"]);
      await sh("rm -rf /tmp/* /tmp/.[!.]*");
      await running.dispose();
      expect(await sh("pgrep -x sleep -a | grep 300 || true")).toBe("");
    } finally {
      await sandbox.deleteByTaskId(taskId);
    }
  });

  it("delivers userns isolation — container root maps to a non-root host uid", async () => {
    // The rootless daemon's defining property: the container sees uid 0
    // inside, and the daemon's user namespace maps it to the daemon's
    // non-root host user. `id -u` inside returns 0, and the container's
    // `/proc/self/uid_map` names the host uid it maps to.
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

    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-0000000000bb";

    const handle = await sandbox.create({
      taskId,
      worktree: { hostPath: workspaceTmp },
      homeVolume: { volumeName: homeVolume },
      image: TEST_IMAGE,
      resourceLimits: RESOURCE_LIMITS,
      expiresAt: new Date(Date.now() + 60_000),
      network: "bridge",
      dockerSocket: true,
    });

    // Inside the container: `id -u` returns 0 (we run as root).
    const inExec = await handle.execStreaming(["id", "-u"]);
    const inOut = await readToEnd(inExec.stdout);
    const inResult = await inExec.wait();
    expect(inResult.exitCode).toBe(0);
    expect(inOut.trim()).toBe("0");

    // Inside the container, /proc/self/uid_map reports the userns mapping:
    // `0 <hostuid> <range>`, the second column the host-side uid for inner
    // uid 0. Anything other than `0` proves the remapping is in effect. A
    // daemon running as root, without userns-remap, shows `0 0 4294967295`.
    const mapExec = await handle.execStreaming(["cat", "/proc/self/uid_map"]);
    const mapOut = await readToEnd(mapExec.stdout);
    await mapExec.wait();
    const firstLine = mapOut.trim().split("\n")[0] ?? "";
    const cols = firstLine.split(/\s+/).filter((s) => s.length > 0);
    expect(cols.length).toBeGreaterThanOrEqual(3);
    const hostUidForRoot = Number.parseInt(cols[1] ?? "-1", 10);
    expect(hostUidForRoot).toBeGreaterThan(0);

    await sandbox.deleteByTaskId(taskId);
  });
});

async function readToEnd(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8");
}
