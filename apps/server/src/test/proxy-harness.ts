/**
 * A `CogmoSocketProxy` in front of the shared fake daemon, for the proxy's
 * route, ownership, network and volume tests. The daemon knows the task's
 * own container, a child of it, a salvage container that shares the task's
 * `root_task_id` at depth 0, a sibling task's container and one of Cogmo's
 * own, and the volumes in `DAEMON_VOLUMES`; the fake `ContainerRows` returns
 * the rows each task's store read would, the fake `ChildContainers` records
 * every child write as done, and the fake `TaskVolumes` returns the task's
 * volume rows, records every volume write as done, and removes any volume
 * it is asked to. The volume name lock
 * is a real one, which a test can hold.
 *
 * `useProxyHarness()` registers the `beforeEach` and `afterEach` that start
 * and stop it, so a test file calls it once at the top level.
 */

import { mkdtemp, rm } from "node:fs/promises";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import { afterEach, beforeEach, expect } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import { z } from "zod";
import { CogmoSocketProxy } from "../sandbox/proxy/index.js";
import type {
  ChildContainers,
  ContainerRows,
  TaskContainerRow,
  TaskNetworkRow,
  TaskNetworks,
  TaskScope,
  TaskVolumeRow,
  TaskVolumes,
} from "../sandbox/proxy/types.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import { expectDefined } from "./assertions.js";
import {
  BRIDGE_NETWORK,
  dockerApi,
  type FakeContainer,
  type FakeDaemonResponder,
  type FakeDockerDaemon,
  type FakeNetwork,
  type FakeVolume,
  requestOverSocket,
  type SocketResponse,
  startFakeDockerDaemon,
} from "./fake-docker-daemon.js";

export const TASK_ID = "019d0000-0000-7000-8000-00000000aaaa";
export const SIBLING_TASK_ID = "019d0000-0000-7000-8000-00000000cccc";

/** A full container or network id that starts with `lead`. */
export function containerId(lead: string): string {
  return `${lead}${"0".repeat(64 - lead.length)}`;
}

/** The task's depth-0 container. */
export const OWN: FakeContainer = {
  id: containerId("1a"),
  name: "cogmo-task-own",
  labels: { "cogmo.root_task": TASK_ID, "cogmo.parent": "" },
};
/** A child with a row under the task's own, as the task's children carry from slice 3 on. */
export const CHILD: FakeContainer = {
  id: containerId("2b"),
  name: "own-child",
  labels: { "cogmo.root_task": TASK_ID, "cogmo.parent": OWN.id },
};
export const SIBLING: FakeContainer = {
  id: containerId("3c"),
  name: "cogmo-task-sibling",
  labels: { "cogmo.root_task": SIBLING_TASK_ID, "cogmo.parent": "" },
};
/** A container Cogmo runs for itself, such as a skills worker. */
export const COGMO_OWN: FakeContainer = {
  id: containerId("4d"),
  name: "cogmo-skills-worker",
  labels: { "cogmo.managed": "true" },
};
/** The container the recorded testcontainers requests name, a child of the task's own. */
export const RECORDED: FakeContainer = {
  id: "477cdbd59ea8e4d2fe700c1a771344e7ee9162a6ad10ccbee9f81ddc7b1fe880",
  name: "capture-alpine",
  labels: { "cogmo.root_task": TASK_ID, "cogmo.parent": OWN.id },
};
/** Coding teardown's salvage container: the task's `root_task_id`, at depth 0, not the task's. */
export const SALVAGE: FakeContainer = {
  id: containerId("7a"),
  name: "cogmo-salvage",
  labels: { "cogmo.root_task": TASK_ID, "cogmo.parent": "" },
};
export const UNKNOWN_ID = containerId("9f");

export const RECORDED_BRIDGE: FakeNetwork = {
  id: "8410490959e2f636b23cdb92ee4452b0e991c0ac62ff8f4011291227641c721c",
  name: "bridge",
};
/** A sibling task's network: on the daemon, owned by no row of this task. */
export const TASK_NETWORK: FakeNetwork = { id: containerId("5e"), name: "task-net" };
/** A network the task created, with a row. */
export const OWN_NETWORK: FakeNetwork = { id: containerId("5a"), name: "own-net" };
export const HOST_NETWORK: FakeNetwork = { id: containerId("6f"), name: "host" };

export const OWN_ROW: TaskContainerRow = {
  id: "019d0000-0000-7000-8000-00000000bbbb",
  dockerId: OWN.id,
  parentId: null,
  depth: 0,
  status: "running",
};
const SIBLING_ROW: TaskContainerRow = {
  id: "019d0000-0000-7000-8000-00000000dddd",
  dockerId: SIBLING.id,
  parentId: null,
  depth: 0,
  status: "running",
};
export const SALVAGE_ROW: TaskContainerRow = {
  id: "019d0000-0000-7000-8000-00000000eeee",
  dockerId: SALVAGE.id,
  parentId: null,
  depth: 0,
  status: "running",
};
export const CHILD_ROW: TaskContainerRow = {
  id: "019d0000-0000-7000-8000-00000000c001",
  dockerId: CHILD.id,
  parentId: OWN_ROW.id,
  depth: 1,
  status: "running",
};
const RECORDED_ROW: TaskContainerRow = {
  id: "019d0000-0000-7000-8000-00000000c002",
  dockerId: RECORDED.id,
  parentId: OWN_ROW.id,
  depth: 1,
  status: "running",
};

export const OWN_NETWORK_ROW: TaskNetworkRow = {
  id: "019d0000-0000-7000-8000-00000000e001",
  dockerId: OWN_NETWORK.id,
};

/** The configured skills deps cache volume, whose name has no `cogmo-` prefix here. */
export const SKILLS_DEPS_VOLUME = "deps-cache";

/** A volume of the task's, labelled for it and this instance, with a row. */
export const OWN_VOLUME: FakeVolume = {
  name: "own-vol",
  labels: {
    "cogmo.managed": "true",
    "cogmo.root_task": TASK_ID,
    "cogmo.instance": "019d0000-0000-7000-8000-0000000000ff",
  },
};
/** A sibling task's volume, with no row of this task. */
export const SIBLING_VOLUME: FakeVolume = {
  name: "sibling-vol",
  labels: {
    "cogmo.managed": "true",
    "cogmo.root_task": SIBLING_TASK_ID,
    "cogmo.instance": "019d0000-0000-7000-8000-0000000000ff",
  },
};
/** A name the task has a row of that now holds the sibling's volume. */
export const REUSED_VOLUME: FakeVolume = { ...SIBLING_VOLUME, name: "reused-vol" };
/** Cogmo's own volume. */
export const COGMO_VOLUME: FakeVolume = {
  name: "cogmo-task-home-x",
  labels: { "cogmo.managed": "true" },
};

/** The volumes the harness's daemon starts with. A row's `gone-vol` is not among them. */
export const DAEMON_VOLUMES: ReadonlyArray<FakeVolume> = [
  OWN_VOLUME,
  SIBLING_VOLUME,
  REUSED_VOLUME,
  COGMO_VOLUME,
];

function volumeRow(lead: string, name: string): TaskVolumeRow {
  return {
    id: `019d0000-0000-7000-8000-0000000${lead}`,
    dockerId: name,
    rootTaskId: TASK_ID,
    instanceId: "019d0000-0000-7000-8000-0000000000ff",
  };
}

export const OWN_VOLUME_ROW = volumeRow("0e001", OWN_VOLUME.name);
export const REUSED_VOLUME_ROW = volumeRow("0e002", REUSED_VOLUME.name);
/** A row whose volume the daemon no longer has. */
export const GONE_VOLUME_ROW = volumeRow("0e003", "gone-vol");
/** The id of the row the fake `TaskVolumes` answers a record with. */
export const RECORDED_VOLUME_ROW_ID = volumeRow("0e004", "recorded").id;

/** The task's `created` volume rows of this instance, as its store read returns them. */
export const TASK_VOLUME_ROWS: ReadonlyArray<TaskVolumeRow> = [
  OWN_VOLUME_ROW,
  REUSED_VOLUME_ROW,
  GONE_VOLUME_ROW,
];

/** The task's rows that are not `reaped`, as its store read returns them. */
export const TASK_ROWS: ReadonlyArray<TaskContainerRow> = [
  OWN_ROW,
  CHILD_ROW,
  RECORDED_ROW,
  SALVAGE_ROW,
];

export const SCOPE: TaskScope = {
  taskId: TASK_ID,
  anchor: { rowId: OWN_ROW.id, dockerId: OWN.id },
  parentDepth: 0,
  runtime: "sysbox-runc",
  cgroupParent: "cogmo-task-abc.slice",
  instanceId: "019d0000-0000-7000-8000-0000000000ff",
  resourceLimits: { cpus: 2, memory_bytes: 1024 ** 3, pids: 256 },
  ttlExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
};

export const SIBLING_SCOPE: TaskScope = {
  ...SCOPE,
  taskId: SIBLING_TASK_ID,
  anchor: { rowId: SIBLING_ROW.id, dockerId: SIBLING.id },
};

const ErrorSchema = z.object({ message: z.string() });

/** The fake daemon with these containers, `networks` and `DAEMON_VOLUMES`. */
export function api(networks: ReadonlyArray<FakeNetwork>): FakeDaemonResponder {
  return daemonApi(networks, DAEMON_VOLUMES);
}

const NETWORKS = [BRIDGE_NETWORK, TASK_NETWORK, HOST_NETWORK, OWN_NETWORK];

/** The fake daemon with these containers and networks, starting with `volumes`, whose state is its own. */
export function volumesApi(volumes: ReadonlyArray<FakeVolume>): FakeDaemonResponder {
  return daemonApi(NETWORKS, volumes);
}

function daemonApi(
  networks: ReadonlyArray<FakeNetwork>,
  volumes: ReadonlyArray<FakeVolume>,
): FakeDaemonResponder {
  return dockerApi({
    images: new Map([["alpine:3", { id: `sha256:${"a".repeat(64)}`, env: [] }]]),
    containers: [OWN, CHILD, SIBLING, COGMO_OWN, RECORDED, SALVAGE],
    networks,
    volumes,
    arch: "amd64",
    bridgeGateway: "172.17.0.1",
    rootless: false,
  });
}

export const API = api(NETWORKS);

export interface ProxyHarness {
  readonly daemon: FakeDockerDaemon;
  readonly proxy: CogmoSocketProxy;
  /** Returns `TASK_ROWS` for the task and the sibling's one row for the sibling. */
  readonly rows: MockProxy<ContainerRows>;
  /** Records each child, and finds each started child's row moved to `running`. */
  readonly children: MockProxy<ChildContainers>;
  /** Returns `OWN_NETWORK_ROW` for the task on its instance; records and reaps as done. */
  readonly networks: MockProxy<TaskNetworks>;
  /** Returns `TASK_VOLUME_ROWS` for the task on its instance; records and reaps as done. */
  readonly volumes: MockProxy<TaskVolumes>;
  /** The proxy's volume name lock. */
  readonly volumeLock: InMemoryVolumeNameLock;
  /** The task's socket. */
  readonly socket: string;
  send(
    method: string,
    path: string,
    body?: string,
    headers?: Record<string, string>,
  ): Promise<SocketResponse>;
  /** Every request the daemon received, as `METHOD url`. */
  received(): string[];
  /** Assert the status, and that the daemon received exactly `reached`. */
  expectRejected(r: SocketResponse, status: number, reached: ReadonlyArray<string>): void;
  /** Write `request` on a fresh connection to the task's socket and collect everything until it closes. */
  rawExchange(request: string): Promise<string>;
  /**
   * Write an upgrade `request`, end the client's side at once, and collect
   * everything, as latin1, until the connection closes: the daemon ends a
   * switched stream once the client has ended its side.
   */
  upgradeExchange(request: string | Buffer): Promise<string>;
}

interface Running {
  baseDir: string;
  daemon: FakeDockerDaemon;
  proxy: CogmoSocketProxy;
  rows: MockProxy<ContainerRows>;
  children: MockProxy<ChildContainers>;
  networks: MockProxy<TaskNetworks>;
  volumes: MockProxy<TaskVolumes>;
  volumeLock: InMemoryVolumeNameLock;
  socket: string;
}

export function useProxyHarness(): ProxyHarness {
  let running: Running | undefined;
  const current = (): Running => expectDefined(running, "the proxy harness");

  beforeEach(async () => {
    const baseDir = await mkdtemp(join(tmpdir(), "cogmo-proxy-harness-"));
    const daemon = await startFakeDockerDaemon(join(baseDir, "docker.sock"), api(NETWORKS));
    const rows = mock<ContainerRows>();
    rows.forTask.mockImplementation((taskId) =>
      okAsync(taskId === TASK_ID ? TASK_ROWS : [SIBLING_ROW]),
    );
    const children = mock<ChildContainers>();
    children.record.mockReturnValue(okAsync(undefined));
    children.started.mockReturnValue(okAsync({ kind: "started" }));
    children.removed.mockReturnValue(okAsync(undefined));
    // The daemon has every child the rows name.
    children.reconcile.mockImplementation((live) => okAsync(live));
    const networks = mock<TaskNetworks>();
    networks.forTask.mockImplementation((taskId, instanceId) =>
      okAsync(taskId === TASK_ID && instanceId === SCOPE.instanceId ? [OWN_NETWORK_ROW] : []),
    );
    networks.record.mockReturnValue(okAsync(undefined));
    networks.reaped.mockReturnValue(okAsync(undefined));
    // The daemon has every network the rows name.
    networks.reconcile.mockImplementation((rows) => okAsync(rows));
    const volumes = mock<TaskVolumes>();
    volumes.forTask.mockImplementation((taskId, instanceId) =>
      okAsync(taskId === TASK_ID && instanceId === SCOPE.instanceId ? TASK_VOLUME_ROWS : []),
    );
    volumes.record.mockImplementation((volume) =>
      okAsync({
        id: RECORDED_VOLUME_ROW_ID,
        dockerId: volume.dockerId,
        rootTaskId: volume.rootTaskId,
        instanceId: volume.instanceId,
      }),
    );
    volumes.removeUnkept.mockResolvedValue({ kind: "removed" });
    volumes.reaped.mockReturnValue(okAsync(undefined));
    const volumeLock = new InMemoryVolumeNameLock();
    const proxy = await CogmoSocketProxy.create({
      socketDir: join(baseDir, "sockets"),
      hostDockerSocket: daemon.socketPath,
      containerRows: rows,
      childContainers: children,
      taskNetworks: networks,
      taskVolumes: volumes,
      volumeNameLock: volumeLock,
      skillsDepsVolume: SKILLS_DEPS_VOLUME,
    });
    const socket = await proxy.registerTask(SCOPE);
    running = {
      baseDir,
      daemon,
      proxy,
      rows,
      children,
      networks,
      volumes,
      volumeLock,
      socket,
    };
  });

  afterEach(async () => {
    const { baseDir, daemon, proxy } = current();
    running = undefined;
    await proxy.close();
    await daemon.close();
    await rm(baseDir, { recursive: true, force: true });
  });

  const received = () =>
    current()
      .daemon.requests()
      .map((r) => `${r.method} ${r.url}`);

  return {
    get daemon() {
      return current().daemon;
    },
    get proxy() {
      return current().proxy;
    },
    get rows() {
      return current().rows;
    },
    get children() {
      return current().children;
    },
    get networks() {
      return current().networks;
    },
    get volumes() {
      return current().volumes;
    },
    get volumeLock() {
      return current().volumeLock;
    },
    get socket() {
      return current().socket;
    },
    send: (method, path, body, headers) =>
      requestOverSocket(current().socket, {
        method,
        path,
        ...(body !== undefined && { body }),
        ...(headers !== undefined && { headers }),
      }),
    received,
    expectRejected: (r, status, reached) => {
      expect(r.status, r.body).toBe(status);
      expect(received()).toEqual(reached);
    },
    rawExchange: (request) => rawExchange(current().socket, request),
    upgradeExchange: (request) => upgradeExchange(current().socket, request),
  };
}

/** The resolve lookup the proxy makes for a container ref. */
export function resolveOf(ref: string): string {
  return `GET /containers/${ref}/json`;
}

/** A rejection's message. */
export function message(r: SocketResponse): string {
  return ErrorSchema.parse(JSON.parse(r.body)).message;
}

/** A request preamble asking to upgrade to a raw stream (`Upgrade: tcp`), with no body. */
export function upgradeRequest(method: string, path: string): string {
  return upgradeRequestWith(method, path, "tcp");
}

/** A request preamble asking to upgrade to `protocol`, with no body. */
export function upgradeRequestWith(method: string, path: string, protocol: string): string {
  return [
    `${method} ${path} HTTP/1.1`,
    "Host: docker",
    "Connection: Upgrade",
    `Upgrade: ${protocol}`,
    "Content-Length: 0",
    "",
    "",
  ].join("\r\n");
}

/** `count` filler header lines, each `a: 1`, joined for a hand-built request. */
export function fillerHeaders(count: number): string {
  return Array.from({ length: count }, () => "a: 1").join("\r\n");
}

function upgradeExchange(socketPath: string, request: string | Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: socketPath, allowHalfOpen: true });
    const chunks: Buffer[] = [];
    client.on("data", (c: Buffer) => chunks.push(c));
    client.on("error", reject);
    client.on("close", () => resolve(Buffer.concat(chunks).toString("latin1")));
    client.once("connect", () => client.end(request));
  });
}

function rawExchange(socketPath: string, request: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: socketPath });
    const chunks: Buffer[] = [];
    client.on("data", (c: Buffer) => chunks.push(c));
    client.on("error", reject);
    client.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    client.once("connect", () => client.write(request));
  });
}
