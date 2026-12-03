/// <reference path="../../test/vitest.d.ts" />

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Docker from "dockerode";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Transactor } from "../db/index.js";
import { createTestDatabase } from "../test/pglite.js";
import { sessionNetwork } from "../test/session-network.js";
import { LocalDockerSandboxClient } from "./index.js";
import { LABEL_INSTANCE, LABEL_MANAGED } from "./labels.js";
import { DrizzleSandboxStore } from "./store/index.js";
import type { ResourceLimits } from "./types.js";
import { InMemoryVolumeNameLock } from "./volume-name-lock.js";

/**
 * Sysbox-runtime e2e — proves the supervisor actually creates `sysbox-runc`
 * containers in an environment where sysbox is registered, and that the
 * runtime delivers its core promise (userns isolation: container root maps
 * to a non-root host uid).
 *
 * Gated by SANDBOX_RUNTIME=sysbox env. Skipped on dev machines that don't
 * have sysbox installed; runs in the GHA `sysbox-e2e` job which installs
 * sysbox 0.7.1 via .deb on `ubuntu-24.04`. The runc-flavoured supervisor
 * tests in `supervisor.integration.test.ts` cover the rest of the lifecycle.
 */

const SHOULD_RUN = process.env.SANDBOX_RUNTIME === "sysbox";
const TEST_IMAGE =
  "mirror.gcr.io/library/alpine:3.24.2@sha256:294b683cb724975bec92580e1e685676bd4b50bda910ddb8c51d4cabeaec77e6";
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
  workspaceTmp = mkdtempSync(join(tmpdir(), "cogmo-sysbox-it-"));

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

describe.skipIf(!SHOULD_RUN)("LocalDockerSandboxClient (sysbox runtime, GHA only)", () => {
  it("creates a sysbox-runc container and inspects with the right runtime", async () => {
    const inst = await tx((trx) =>
      store.insertInstance(trx, { host: "test-host", pid: process.pid }),
    );
    testFileInstanceIds.push(inst.id);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      runtime: "sysbox",
      instanceId: inst.id,
    });
    sandboxes.push(sandbox);

    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-0000000000aa";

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

    const inspected = await docker.getContainer(handle.state.dockerId).inspect();
    expect(inspected.HostConfig.Runtime).toBe("sysbox-runc");
    expect(inspected.Config.Labels?.[LABEL_INSTANCE]).toBe(inst.id);

    await sandbox.deleteByTaskId(taskId);
  });

  it("creates a none session with no interface but loopback", async () => {
    const inst = await tx((trx) =>
      store.insertInstance(trx, { host: "test-host", pid: process.pid }),
    );
    testFileInstanceIds.push(inst.id);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      runtime: "sysbox",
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

  it("delivers userns isolation — container root maps to a non-root host uid", async () => {
    // Sysbox's defining property: the container sees uid 0 inside, but on
    // the host it's a remapped uid (typically 100000+ from a sysbox-managed
    // subuid range). We verify by running `id -u` inside (returns 0) and
    // separately reading the rootfs ownership from the host (would be uid 0
    // under runc, remapped under sysbox).
    const inst = await tx((trx) =>
      store.insertInstance(trx, { host: "test-host", pid: process.pid }),
    );
    testFileInstanceIds.push(inst.id);
    const sandbox = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store,
      runInTx: tx,
      runtime: "sysbox",
      instanceId: inst.id,
    });
    sandboxes.push(sandbox);

    const homeVolume = uniqueName("cogmo-task-home");
    homeVolumes.push(homeVolume);
    const taskId = "019d0000-0000-7000-8000-0000000000bb";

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

    // Inside the container: `id -u` returns 0 (we run as root).
    const inExec = await handle.execStreaming(["id", "-u"]);
    const inOut = await readToEnd(inExec.stdout);
    const inResult = await inExec.wait();
    expect(inResult.exitCode).toBe(0);
    expect(inOut.trim()).toBe("0");

    // Inside the container, /proc/self/uid_map reports the userns mapping.
    // Sysbox-style mapping looks like `         0      <hostuid>      <range>`
    // — the second column is the *host-side* uid for inner uid 0. Anything
    // other than `0` proves userns remapping is in effect. Under plain runc
    // (without userns-remap on the daemon) we'd see `0 0 4294967295`.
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
