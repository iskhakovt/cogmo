import { createHash } from "node:crypto";
import * as net from "node:net";
import { errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { expectDefined } from "../../test/assertions.js";
import {
  COMPOSE_CONTAINER_CREATE_REQUEST,
  COMPOSE_CONTAINER_ID,
  COMPOSE_CONTAINER_INSPECT_REQUEST,
  COMPOSE_DOWN_CONTAINER_REQUESTS,
  COMPOSE_NETWORK_ID,
} from "../../test/docker-compose-container-requests.js";
import {
  BRIDGE_NETWORK,
  dockerApi,
  type FakeDaemonResponder,
  requestOverSocket,
  respondJson,
} from "../../test/fake-docker-daemon.js";
import {
  CHILD,
  containerId,
  DAEMON_VOLUMES,
  GONE_VOLUME_ROW,
  message,
  OWN,
  OWN_NETWORK,
  OWN_NETWORK_ROW,
  OWN_VOLUME,
  OWN_VOLUME_ROW,
  SCOPE,
  SIBLING_SCOPE,
  TASK_ID,
  TASK_ROWS,
  TASK_VOLUME_ROWS,
  useProxyHarness,
  volumesApi,
} from "../../test/proxy-harness.js";
import type {
  RecordFailed,
  StoreFailed,
  TaskContainerRow,
  TaskNetworkRow,
  TaskVolumeRow,
  VolumeRecordFailed,
} from "./types.js";

const h = useProxyHarness();

const STORE_FAILED: StoreFailed = { kind: "store_failed", cause: new Error("db") };

const IMAGE_INSPECT = "GET /images/alpine:3/json";

const NEW_VOLUME_ROW_ID = "019d0000-0000-7000-8000-0000000e0009";

/** The daemon's networks, containers and volumes as the harness starts them. */
let daemonApi: FakeDaemonResponder;

beforeEach(() => {
  daemonApi = volumesApi(DAEMON_VOLUMES);
  h.daemon.setResponder(daemonApi);
});

afterEach(() => {
  vi.useRealTimers();
});

const ForwardedSchema = z.looseObject({
  HostConfig: z.looseObject({}),
  NetworkingConfig: z.looseObject({}).optional(),
});

function create(body: Record<string, unknown>) {
  return h.send("POST", "/containers/create", JSON.stringify({ Image: "alpine:3", ...body }));
}

/** The body the daemon received for the create. */
function forwarded() {
  const sent = h.daemon.requests().find((r) => r.url.startsWith("/containers/create"));
  return ForwardedSchema.parse(JSON.parse(expectDefined(sent, "the forwarded create").body));
}

/** The daemon requests other than the image inspect, which every create makes first. */
function lookups(): string[] {
  return h.received().filter((line) => line !== IMAGE_INSPECT);
}

/**
 * Resolve once `ready` holds, polling on the event loop's check phase:
 * `vi.waitFor` advances fake timers, which would fire the bounds under test.
 */
async function until(ready: () => boolean): Promise<void> {
  while (!ready()) await new Promise((resolve) => setImmediate(resolve));
}

/** Whether the volume name lock grants `name` at once. */
async function isFree(name: string): Promise<boolean> {
  return (await h.volumeLock.withName(name, { waitMs: 0 }, async () => undefined)).isOk();
}

/** Hold `name` until the returned release is called. */
function holdName(name: string): { release: () => void; held: Promise<unknown> } {
  const { promise, resolve } = Promise.withResolvers<void>();
  const held = h.volumeLock.withName(name, { waitMs: 0 }, () => promise);
  return { release: resolve, held };
}

/** The task's volume rows once its create of `new-vol` has committed its row. */
const ROWS_WITH_NEW_VOL: ReadonlyArray<TaskVolumeRow> = [
  ...TASK_VOLUME_ROWS,
  { ...OWN_VOLUME_ROW, id: NEW_VOLUME_ROW_ID, dockerId: "new-vol" },
];

/**
 * Answer the task's volume rows at once to a container create's row check,
 * and its re-read under the locks only once the returned `resolve` is called.
 */
function pendingRowsReRead(): { resolve: () => void } {
  const rows = Promise.withResolvers<void>();
  h.volumes.forTask
    .mockReturnValueOnce(okAsync(TASK_VOLUME_ROWS))
    .mockReturnValueOnce(
      new ResultAsync(
        rows.promise.then(() => ok<ReadonlyArray<TaskVolumeRow>, StoreFailed>(TASK_VOLUME_ROWS)),
      ),
    );
  return { resolve: () => rows.resolve() };
}

/** Hold the daemon's answers to volume creates until the returned release is called. */
function holdVolumeCreates(): () => void {
  const answer = Promise.withResolvers<void>();
  h.daemon.setResponder((req, res, raw) => {
    if (req.url !== "/volumes/create") return daemonApi(req, res, raw);
    void answer.promise.then(() => daemonApi(req, res, raw));
  });
  return answer.resolve;
}

/** Hold the daemon's answers to container creates until the returned release is called. */
function holdCreates(): () => void {
  const answer = Promise.withResolvers<void>();
  h.daemon.setResponder((req, res, raw) => {
    if (!req.url.startsWith("/containers/create")) return daemonApi(req, res, raw);
    void answer.promise.then(() => daemonApi(req, res, raw));
  });
  return answer.resolve;
}

/** `n` Binds entries, each of a volume of its own. */
function volumeBinds(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `vol${i}:/m${i}`);
}

describe("container create naming a network", () => {
  it.each([
    ["its name", OWN_NETWORK.name],
    ["its id", OWN_NETWORK.id],
    ["an id prefix", OWN_NETWORK.id.slice(0, 12)],
  ])(
    "forwards a NetworkMode naming an owned network by %s, rewritten to its id",
    async (_l, ref) => {
      const r = await create({ HostConfig: { NetworkMode: ref } });

      expect(r.status, r.body).toBe(201);
      expect(forwarded().HostConfig.NetworkMode).toBe(OWN_NETWORK.id);
      expect(lookups()).toEqual([`GET /networks/${ref}`, "POST /containers/create"]);
    },
  );

  it("forwards an EndpointsConfig key naming an owned network, rewritten to its id with its Aliases", async () => {
    const r = await create({
      HostConfig: { NetworkMode: OWN_NETWORK.name },
      NetworkingConfig: {
        EndpointsConfig: { [OWN_NETWORK.name]: { Aliases: ["db"] }, bridge: { Aliases: null } },
      },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwarded().NetworkingConfig).toEqual({
      EndpointsConfig: { [OWN_NETWORK.id]: { Aliases: ["db"] }, bridge: { Aliases: null } },
    });
    expect(h.networks.forTask).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a sibling task's network", "task-net"],
    ["a missing network", "no-such-net"],
    ["the host network", "Host"],
  ])("answers 404 to a NetworkMode naming %s, sending no create", async (_l, ref) => {
    const r = await create({ HostConfig: { NetworkMode: ref } });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`network ${ref} not found`);
    expect(h.received()).not.toContain("POST /containers/create");
  });

  it.each([
    ["a sibling task's network", "task-net"],
    ["a missing network", "no-such-net"],
    ["the host network", "host"],
  ])("answers 404 to an EndpointsConfig key naming %s, sending no create", async (_l, ref) => {
    const r = await create({ NetworkingConfig: { EndpointsConfig: { [ref]: {} } } });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`network ${ref} not found`);
    expect(h.received()).not.toContain("POST /containers/create");
  });

  it("answers 404 to an empty EndpointsConfig key before any network lookup", async () => {
    const r = await create({ NetworkingConfig: { EndpointsConfig: { "": {} } } });

    expect(r.status, r.body).toBe(404);
    expect(lookups()).toEqual([]);
  });

  it("answers 400 to two EndpointsConfig keys naming one network, sending no create", async () => {
    const r = await create({
      NetworkingConfig: { EndpointsConfig: { [OWN_NETWORK.name]: {}, [OWN_NETWORK.id]: {} } },
    });

    expect(r.status, r.body).toBe(400);
    expect(message(r)).toContain(OWN_NETWORK.id);
    expect(h.received()).not.toContain("POST /containers/create");
  });

  it.each([
    ["NetworkMode", { HostConfig: { NetworkMode: "net\ud800" } }],
    ["an EndpointsConfig key", { NetworkingConfig: { EndpointsConfig: { "net\ud800": {} } } }],
  ])(
    "answers 404 to a network ref in %s that is not well-formed text, before any lookup",
    async (_l, body) => {
      const r = await create(body);

      expect(r.status, r.body).toBe(404);
      expect(lookups()).toEqual([]);
      expect(h.networks.forTask).not.toHaveBeenCalled();
    },
  );

  it("answers 404 to a network ref with a dot segment before any network lookup", async () => {
    const r = await create({ HostConfig: { NetworkMode: `x/../${OWN_NETWORK.name}` } });

    expect(r.status, r.body).toBe(404);
    expect(lookups()).toEqual([]);
    expect(h.networks.forTask).not.toHaveBeenCalled();
  });

  it("moves a row to gone when the inspect of its exact id is answered 404", async () => {
    const gone: TaskNetworkRow = {
      id: "019d0000-0000-7000-8000-00000000e002",
      dockerId: containerId("5b"),
    };
    h.networks.forTask.mockReturnValue(okAsync([OWN_NETWORK_ROW, gone]));

    const r = await create({ HostConfig: { NetworkMode: gone.dockerId } });

    expect(r.status, r.body).toBe(404);
    expect(h.networks.reaped).toHaveBeenCalledWith(gone, "gone");
    expect(h.received()).not.toContain("POST /containers/create");
  });

  it("answers unavailable when the network rows cannot be read, sending no create", async () => {
    h.networks.forTask.mockReturnValue(errAsync(STORE_FAILED));

    const r = await create({ HostConfig: { NetworkMode: OWN_NETWORK.name } });

    expect(r.status, r.body).toBe(503);
    expect(h.received()).not.toContain("POST /containers/create");
  });

  it("reads no network rows for a create naming only the built-in networks", async () => {
    const r = await create({
      HostConfig: { NetworkMode: "bridge" },
      NetworkingConfig: { EndpointsConfig: { bridge: {}, none: {} } },
    });

    expect(r.status, r.body).toBe(201);
    expect(h.networks.forTask).not.toHaveBeenCalled();
  });

  it.each([
    ["NetworkMode", { HostConfig: { NetworkMode: "default" } }],
    ["an EndpointsConfig key", { NetworkingConfig: { EndpointsConfig: { default: {} } } }],
  ])("forwards default as %s with no network lookup", async (_l, body) => {
    const r = await create(body);

    expect(r.status, r.body).toBe(201);
    expect(lookups()).toEqual(["POST /containers/create"]);
    expect(h.networks.forTask).not.toHaveBeenCalled();
  });

  it("forwards the bridge named by an id prefix, as testcontainers names it, as its full id", async () => {
    const prefix = BRIDGE_NETWORK.id.slice(0, 12);

    const r = await create({
      HostConfig: { NetworkMode: prefix },
      NetworkingConfig: { EndpointsConfig: { [prefix]: {} } },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwarded().HostConfig.NetworkMode).toBe(BRIDGE_NETWORK.id);
    expect(forwarded().NetworkingConfig).toEqual({ EndpointsConfig: { [BRIDGE_NETWORK.id]: {} } });
  });

  it.each([
    ["the bridge's id prefix and bridge", [BRIDGE_NETWORK.id.slice(0, 12), "bridge"]],
    ["the bridge's id and default", [BRIDGE_NETWORK.id, "default"]],
    ["default and bridge", ["default", "bridge"]],
  ])("answers 400 to EndpointsConfig keys naming the bridge twice, by %s", async (_l, keys) => {
    const r = await create({
      NetworkingConfig: { EndpointsConfig: Object.fromEntries(keys.map((k) => [k, {}])) },
    });

    expect(r.status, r.body).toBe(400);
    expect(message(r)).toContain("network bridge more than once");
    expect(h.received()).not.toContain("POST /containers/create");
  });
});

describe("container create mounting a volume", () => {
  it.each(["own-vol:/data", "own-vol:/data:rw", "own-vol:/data:ro,nocopy"])(
    "forwards the Binds entry %s of an owned volume unchanged",
    async (bind) => {
      const r = await create({ HostConfig: { Binds: [bind] } });

      expect(r.status, r.body).toBe(201);
      expect(forwarded().HostConfig.Binds).toEqual([bind]);
      expect(lookups()).toEqual(["GET /volumes/own-vol", "POST /containers/create"]);
      expect(await isFree("own-vol")).toBe(true);
    },
  );

  it("forwards a volume mount of an owned volume with its allowed fields, dropping zero ones", async () => {
    const r = await create({
      HostConfig: {
        Mounts: [
          {
            Type: "volume",
            Source: "own-vol",
            Target: "/data",
            ReadOnly: true,
            Consistency: "",
            BindOptions: null,
            TmpfsOptions: null,
            VolumeOptions: { NoCopy: true, Subpath: "sub", Labels: {}, DriverConfig: null },
          },
        ],
      },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwarded().HostConfig.Mounts).toEqual([
      {
        Type: "volume",
        Source: "own-vol",
        Target: "/data",
        ReadOnly: true,
        VolumeOptions: { NoCopy: true, Subpath: "sub" },
      },
    ]);
  });

  it.each([
    ["a sibling task's volume, with no row", "sibling-vol", []],
    ["a name with no volume and no row", "newname", []],
    ["Cogmo's own volume", "cogmo-task-home-x", []],
    ["a row's name holding another task's volume", "reused-vol", ["GET /volumes/reused-vol"]],
  ])("answers 404 to a Binds source naming %s, sending no create", async (_l, name, inspected) => {
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const r = await create({ HostConfig: { Binds: [`${name}:/data`] } });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`get ${name}: no such volume`);
    expect(lookups()).toEqual(inspected);
    expect(withNames).toHaveBeenCalledTimes(inspected.length);
    expect(await isFree(name)).toBe(true);
  });

  it("answers 404 at once to a rowless source whose name another holds, taking no lock", async () => {
    const held = holdName("new-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const r = await create({ HostConfig: { Binds: ["own-vol:/a", "new-vol:/b"] } });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe("get new-vol: no such volume");
    expect(withNames).not.toHaveBeenCalled();
    expect(lookups()).toEqual([]);
    held.release();
    await held.held;
  });

  it("waits for a rowless source the task is creating, and serves it once that create commits its row", async () => {
    const volumeCreated = holdVolumeCreates();
    const volumeCreate = h.send("POST", "/volumes/create", JSON.stringify({ Name: "new-vol" }));
    await vi.waitFor(() => expect(h.received()).toContain("POST /volumes/create"));
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const sent = create({ HostConfig: { Binds: ["new-vol:/data"] } });
    await vi.waitFor(() => expect(withNames).toHaveBeenCalledTimes(1));
    h.volumes.forTask.mockReturnValue(okAsync(ROWS_WITH_NEW_VOL));
    volumeCreated();

    expect((await volumeCreate).status).toBe(201);
    const r = await sent;
    expect(r.status, r.body).toBe(201);
    expect(lookups()).toContain("GET /volumes/new-vol");
  });

  it("serves a rowless source whose create the task commits and settles during its row check", async () => {
    const volumeCreated = holdVolumeCreates();
    const volumeCreate = h.send("POST", "/volumes/create", JSON.stringify({ Name: "new-vol" }));
    await vi.waitFor(() => expect(h.received()).toContain("POST /volumes/create"));
    const checkRead = Promise.withResolvers<void>();
    h.volumes.forTask
      .mockReturnValueOnce(
        new ResultAsync(
          checkRead.promise.then(() =>
            ok<ReadonlyArray<TaskVolumeRow>, StoreFailed>(TASK_VOLUME_ROWS),
          ),
        ),
      )
      .mockReturnValue(okAsync(ROWS_WITH_NEW_VOL));
    const reads = h.volumes.forTask.mock.calls.length;

    const sent = create({ HostConfig: { Binds: ["new-vol:/data"] } });
    await vi.waitFor(() => expect(h.volumes.forTask.mock.calls.length).toBe(reads + 1));
    volumeCreated();
    expect((await volumeCreate).status).toBe(201);
    checkRead.resolve();

    const r = await sent;
    expect(r.status, r.body).toBe(201);
  });

  it("denies a create mounting more than 16 distinct volumes before any volume lookup", async () => {
    const r = await create({ HostConfig: { Binds: volumeBinds(17) } });

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain("more than 16 volumes");
    expect(h.volumes.forTask).not.toHaveBeenCalled();
  });

  it("checks a create mounting 16 distinct volumes, one of them twice", async () => {
    const r = await create({ HostConfig: { Binds: [...volumeBinds(16), "vol0:/again"] } });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe("get vol0: no such volume");
  });

  it("answers 404 to a volume mount naming a volume the task does not own", async () => {
    const r = await create({
      HostConfig: { Mounts: [{ Type: "volume", Source: "sibling-vol", Target: "/data" }] },
    });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe("get sibling-vol: no such volume");
    expect(lookups()).toEqual([]);
  });

  it("moves a source's row to gone when its inspect is answered 404, sending no create", async () => {
    const r = await create({ HostConfig: { Binds: [`${GONE_VOLUME_ROW.dockerId}:/data`] } });

    expect(r.status, r.body).toBe(404);
    expect(h.volumes.reaped).toHaveBeenCalledWith(GONE_VOLUME_ROW, "gone");
    expect(lookups()).toEqual([`GET /volumes/${GONE_VOLUME_ROW.dockerId}`]);
  });

  it.each([
    "own-vol:/data:z",
    "own-vol:/data:Z",
    "own-vol:/data:rshared",
    "own-vol:/data:rw,z",
    "own-vol:/data:",
    "own-vol:/data:rw:x",
    "own-vol",
    "/etc:/host-etc",
    "./own-vol:/data",
  ])("denies the Binds entry %s before any daemon lookup", async (bind) => {
    const r = await create({ HostConfig: { Binds: [bind] } });

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain("Binds");
  });

  it.each([
    ["VolumeOptions.Labels", { VolumeOptions: { Labels: { a: "b" } } }],
    ["VolumeOptions.DriverConfig", { VolumeOptions: { DriverConfig: { Name: "local" } } }],
    ["BindOptions", { BindOptions: { Propagation: "rshared" } }],
    ["Consistency", { Consistency: "cached" }],
    ["TmpfsOptions", { TmpfsOptions: { SizeBytes: 1024 } }],
    ["Source", { Source: "/etc" }],
  ])("denies a volume mount's %s before any daemon lookup", async (field, extra) => {
    const r = await create({
      HostConfig: { Mounts: [{ Type: "volume", Source: "own-vol", Target: "/data", ...extra }] },
    });

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain(field);
  });

  it.each(["a/", "a//b", "./a"])(
    "forwards a volume mount's Subpath %s, which stays inside the volume",
    async (subpath) => {
      const r = await create({
        HostConfig: {
          Mounts: [
            {
              Type: "volume",
              Source: "own-vol",
              Target: "/d",
              VolumeOptions: { Subpath: subpath },
            },
          ],
        },
      });

      expect(r.status, r.body).toBe(201);
    },
  );

  it.each(["/abs", "../up", "a/../../up", "a/.."])(
    "denies a volume mount's Subpath %s before any daemon lookup",
    async (subpath) => {
      const r = await create({
        HostConfig: {
          Mounts: [
            {
              Type: "volume",
              Source: "own-vol",
              Target: "/d",
              VolumeOptions: { Subpath: subpath },
            },
          ],
        },
      });

      h.expectRejected(r, 403, []);
      expect(message(r)).toContain("Subpath");
    },
  );

  it.each([
    ["Source", false],
    ["Source", 0],
    ["VolumeOptions", false],
    ["VolumeOptions", []],
  ])("drops a tmpfs mount's %s given as the zero %j", async (field, zero) => {
    const r = await create({
      HostConfig: { Mounts: [{ Type: "tmpfs", Target: "/scratch", [field]: zero }] },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwarded().HostConfig.Mounts).toEqual([{ Type: "tmpfs", Target: "/scratch" }]);
  });

  it.each([
    ["Consistency", false],
    ["TmpfsOptions", 0],
  ])("drops a volume mount's %s given as the zero %j", async (field, zero) => {
    const r = await create({
      HostConfig: { Mounts: [{ Type: "volume", Source: "own-vol", Target: "/d", [field]: zero }] },
    });

    expect(r.status, r.body).toBe(201);
    expect(forwarded().HostConfig.Mounts).toEqual([
      { Type: "volume", Source: "own-vol", Target: "/d" },
    ]);
  });

  it("answers 400 to a mount field holding a deeply nested object, which is no zero", async () => {
    const depth = 100_000;
    const nested = `${'{"a":'.repeat(depth)}0${"}".repeat(depth)}`;
    const mount = `{"Type":"tmpfs","Target":"/scratch","Source":${nested}}`;
    const r = await h.send(
      "POST",
      "/containers/create",
      `{"Image":"alpine:3","HostConfig":{"Mounts":[${mount}]}}`,
    );

    h.expectRejected(r, 400, []);
  });

  it.each([
    ["a volume mount's Source", { Type: "volume", Source: false, Target: "/d" }],
    ["a volume mount's VolumeOptions", { Type: "volume", Source: "own-vol", VolumeOptions: [] }],
    ["a tmpfs mount's TmpfsOptions", { Type: "tmpfs", Target: "/d", TmpfsOptions: "big" }],
  ])("answers 400 to %s of the wrong type, before any lookup", async (_l, mount) => {
    const r = await create({ HostConfig: { Mounts: [mount] } });

    h.expectRejected(r, 400, []);
  });

  it("denies a volume mount with no Source, which the daemon would create", async () => {
    const r = await create({ HostConfig: { Mounts: [{ Type: "volume", Target: "/anon" }] } });

    h.expectRejected(r, 403, []);
    expect(message(r)).toContain("Source");
  });

  it.each([
    ["a Binds entry that is not a string", { Binds: [1] }],
    [
      "a NoCopy that is not a boolean",
      { Mounts: [{ Type: "volume", Source: "own-vol", VolumeOptions: { NoCopy: "yes" } }] },
    ],
  ])("answers 400 to %s", async (_l, hostConfig) => {
    const r = await create({ HostConfig: hostConfig });

    h.expectRejected(r, 400, []);
  });

  it("answers unavailable when the volume rows cannot be read, sending no create", async () => {
    h.volumes.forTask.mockReturnValue(errAsync(STORE_FAILED));

    const r = await create({ HostConfig: { Binds: ["own-vol:/data"] } });

    expect(r.status, r.body).toBe(503);
    expect(lookups()).toEqual([]);
    expect(await isFree("own-vol")).toBe(true);
  });

  it("answers unavailable when a source's inspect fails, sending no create", async () => {
    h.daemon.setResponder((req, res, raw) =>
      req.url === "/volumes/own-vol"
        ? respondJson(res, 500, { message: "x" })
        : daemonApi(req, res, raw),
    );

    const r = await create({ HostConfig: { Binds: ["own-vol:/data"] } });

    expect(r.status, r.body).toBe(503);
    expect(lookups()).toEqual(["GET /volumes/own-vol"]);
    expect(h.volumes.reaped).not.toHaveBeenCalled();
    expect(await isFree("own-vol")).toBe(true);
  });

  it("ends its admission with a source refused under its lock, so teardown has no create to wait for", async () => {
    const withNames = vi.spyOn(h.volumeLock, "withNames");
    const r = await create({ HostConfig: { Binds: ["reused-vol:/data"] } });
    expect(r.status, r.body).toBe(404);
    expect(withNames).toHaveBeenCalledTimes(1);

    const started = Date.now();
    await h.proxy.unregisterTask(TASK_ID);

    expect(Date.now() - started).toBeLessThan(1_000);
  });
});

describe("container create under its sources' name locks", () => {
  it("takes a volume mounted twice, through Binds and Mounts, once, its ownership check under it", async () => {
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const r = await create({
      HostConfig: {
        Binds: ["own-vol:/a", "own-vol:/b:ro"],
        Mounts: [{ Type: "volume", Source: "own-vol", Target: "/c" }],
      },
    });

    expect(r.status, r.body).toBe(201);
    expect(withNames).toHaveBeenCalledTimes(1);
    expect([...expectDefined(withNames.mock.calls[0], "the create's lock")[0]]).toEqual([
      "own-vol",
    ]);
    expect(lookups()).toEqual(["GET /volumes/own-vol", "POST /containers/create"]);
  });

  it("takes a source's name after its policy lookups and holds it until the daemon answers the create", async () => {
    const release = holdCreates();
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } });
    await vi.waitFor(() => expect(h.received()).toContain("POST /containers/create"));
    expect(h.received()).toEqual([
      IMAGE_INSPECT,
      "GET /volumes/own-vol",
      "POST /containers/create",
    ]);
    expect(await isFree("own-vol")).toBe(false);

    release();

    expect((await sent).status).toBe(201);
    expect(await isFree("own-vol")).toBe(true);
  });

  it("clears its checks' bound once they pass, leaving only the create's deadline armed while the daemon answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const release = holdCreates();
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } });
    await until(() => h.received().includes("POST /containers/create"));

    expect(vi.getTimerCount()).toBe(1);

    release();
    expect((await sent).status).toBe(201);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("answers unavailable after waiting 5 seconds for a held source, sending no create", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = holdName("own-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } });
    await until(() => withNames.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(lookups()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const r = await sent;

    expect(r.status, r.body).toBe(503);
    expect(message(r)).toContain("own-vol is busy");
    expect(lookups()).toEqual([]);
    held.release();
    await held.held;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind once its checks find a source it does not own", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const r = await create({ HostConfig: { Binds: ["reused-vol:/data"] } });

    expect(r.status, r.body).toBe(404);
    expect(lookups()).toEqual(["GET /volumes/reused-vol"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer behind once its client hangs up while it waits for a source", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const held = holdName("own-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");
    const body = JSON.stringify({ Image: "alpine:3", HostConfig: { Binds: ["own-vol:/data"] } });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    await until(() => withNames.mock.calls.length === 1);
    const waited = expectDefined(withNames.mock.results[0], "the create's wait").value;

    client.destroy();
    await waited;
    // A turn of the event loop, so the create's plan finishes after its wait.
    await new Promise((resolve) => setImmediate(resolve));

    expect(vi.getTimerCount()).toBe(0);
    held.release();
    await held.held;
  });

  it("serves a create once its source's holder releases it", async () => {
    const held = holdName("own-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } });
    await vi.waitFor(() => expect(withNames).toHaveBeenCalledTimes(1));
    expect(lookups()).toEqual([]);

    held.release();

    expect((await sent).status).toBe(201);
  });

  it("holds its sources through the child row's insert after the daemon's 201", async () => {
    const inserted = Promise.withResolvers<void>();
    h.children.record.mockReturnValue(
      new ResultAsync(inserted.promise.then(() => ok<void, RecordFailed>(undefined))),
    );
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } });
    await vi.waitFor(() => expect(h.children.record).toHaveBeenCalledTimes(1));
    expect(await isFree("own-vol")).toBe(false);

    inserted.resolve();

    expect((await sent).status).toBe(201);
    expect(await isFree("own-vol")).toBe(true);
  });

  it("sends nothing once its client hangs up during its sources' checks", async () => {
    const inspected = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/volumes/own-vol") return daemonApi(req, res, raw);
      void inspected.promise.then(() => daemonApi(req, res, raw));
    });
    const body = JSON.stringify({ Image: "alpine:3", HostConfig: { Binds: ["own-vol:/data"] } });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    await vi.waitFor(() => expect(lookups()).toEqual(["GET /volumes/own-vol"]));

    client.destroy();
    await new Promise((resolve) => client.once("close", resolve));
    inspected.resolve();

    await vi.waitFor(async () => expect(await isFree("own-vol")).toBe(true));
    expect(lookups()).toEqual(["GET /volumes/own-vol"]);
    expect(h.children.record).not.toHaveBeenCalled();
  });

  it("stops its checks once its client hangs up during the first of several inspects", async () => {
    h.volumes.forTask.mockReturnValue(
      okAsync([
        ...TASK_VOLUME_ROWS,
        { ...OWN_VOLUME_ROW, id: NEW_VOLUME_ROW_ID, dockerId: "own-vol2" },
      ]),
    );
    const inspected = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/volumes/own-vol") return daemonApi(req, res, raw);
      void inspected.promise.then(() => daemonApi(req, res, raw));
    });
    const body = JSON.stringify({
      Image: "alpine:3",
      HostConfig: { Binds: ["own-vol:/a", "own-vol2:/b"] },
    });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    await vi.waitFor(() => expect(lookups()).toEqual(["GET /volumes/own-vol"]));

    client.destroy();

    await vi.waitFor(async () => {
      expect(await isFree("own-vol")).toBe(true);
      expect(await isFree("own-vol2")).toBe(true);
    });
    expect(lookups()).toEqual(["GET /volumes/own-vol"]);
    expect(h.children.record).not.toHaveBeenCalled();
    inspected.resolve();
  });

  it("answers unavailable once its checks take 30 seconds, sending no create", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rows = pendingRowsReRead();
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } });
    await until(() => h.volumes.forTask.mock.calls.length === 2);

    await vi.advanceTimersByTimeAsync(30_000);
    rows.resolve();
    const r = await sent;

    expect(r.status, r.body).toBe(503);
    expect(message(r)).toContain("did not finish in time");
    expect(lookups()).toEqual([]);
    expect(await isFree("own-vol")).toBe(true);
  });

  it("gives the create its full 60-second deadline from the send, after checks that took 20 seconds", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const rows = pendingRowsReRead();
    h.daemon.setResponder((req, res, raw) => {
      if (!req.url.startsWith("/containers/create")) daemonApi(req, res, raw);
    });
    let answered = false;
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } }).finally(() => {
      answered = true;
    });
    await until(() => h.volumes.forTask.mock.calls.length === 2);
    await vi.advanceTimersByTimeAsync(20_000);
    rows.resolve();
    await until(() => h.received().includes("POST /containers/create"));

    await vi.advanceTimersByTimeAsync(59_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect((await sent).status).toBe(502);
    expect(await isFree("own-vol")).toBe(true);
  });

  it("sends nothing for a create mounting no volume once its client hangs up during the image inspect", async () => {
    const inspected = Promise.withResolvers<void>();
    h.daemon.setResponder((req, res, raw) => {
      if (req.url !== "/images/alpine:3/json") return daemonApi(req, res, raw);
      void inspected.promise.then(() => daemonApi(req, res, raw));
    });
    const body = JSON.stringify({ Image: "alpine:3" });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    await vi.waitFor(() => expect(h.received()).toEqual([IMAGE_INSPECT]));

    client.destroy();
    await new Promise((resolve) => client.once("close", resolve));
    inspected.resolve();
    // Teardown waits for every admitted create, so any send has been made by then.
    await vi.waitFor(() => expect(h.rows.forTask).toHaveBeenCalledTimes(2));
    await h.proxy.unregisterTask(TASK_ID);

    expect(h.received()).toEqual([IMAGE_INSPECT]);
    expect(h.children.record).not.toHaveBeenCalled();
  });

  it("leaves the source's queue once its client hangs up, sending nothing", async () => {
    const held = holdName("own-vol");
    const withNames = vi.spyOn(h.volumeLock, "withNames");
    const body = JSON.stringify({ Image: "alpine:3", HostConfig: { Binds: ["own-vol:/data"] } });
    const client = net.createConnection({ path: h.socket });
    client.on("error", () => {});
    client.write(
      `POST /containers/create HTTP/1.1\r\nHost: docker\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
    );
    await vi.waitFor(() => expect(withNames).toHaveBeenCalledTimes(1));
    const waited = expectDefined(withNames.mock.results[0], "the create's wait").value;

    client.destroy();

    expect(await waited).toEqual(
      expect.objectContaining({ error: { kind: "aborted", name: "own-vol" } }),
    );
    held.release();
    await held.held;
    expect(lookups()).toEqual([]);
    expect(h.volumes.forTask).toHaveBeenCalledTimes(1);
  });

  it("releases its sources when the create is cut off at its deadline before the daemon answers", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    h.daemon.setResponder((req, res, raw) => {
      if (!req.url.startsWith("/containers/create")) daemonApi(req, res, raw);
    });
    let answered = false;
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } }).finally(() => {
      answered = true;
    });
    await until(() => h.received().includes("POST /containers/create"));

    await vi.advanceTimersByTimeAsync(59_999);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect((await sent).status).toBe(502);
    expect(await isFree("own-vol")).toBe(true);
    expect(h.children.record).not.toHaveBeenCalled();
  });

  it("releases its sources when the proxy's close cuts the create off before the daemon answers", async () => {
    h.daemon.setResponder((req, res, raw) => {
      if (!req.url.startsWith("/containers/create")) daemonApi(req, res, raw);
    });
    const sent = create({ HostConfig: { Binds: ["own-vol:/data"] } }).catch(() => null);
    await vi.waitFor(() => expect(h.received()).toContain("POST /containers/create"));
    expect(await isFree("own-vol")).toBe(false);

    await h.proxy.close();
    await sent;

    expect(await isFree("own-vol")).toBe(true);
  });
});

describe("container create mounting another task's volume create in flight", () => {
  it("answers 404 at once to a source another task is creating, taking no lock", async () => {
    const volumeCreated = holdVolumeCreates();
    const sibling = await h.proxy.registerTask(SIBLING_SCOPE);
    const theirs = requestOverSocket(sibling, {
      method: "POST",
      path: "/volumes/create",
      body: JSON.stringify({ Name: "new-vol" }),
    });
    await vi.waitFor(() => expect(h.received()).toContain("POST /volumes/create"));
    const withNames = vi.spyOn(h.volumeLock, "withNames");

    const r = await create({ HostConfig: { Binds: ["new-vol:/data"] } });

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe("get new-vol: no such volume");
    expect(withNames).not.toHaveBeenCalled();
    volumeCreated();
    expect((await theirs).status).toBe(201);
  });
});

describe("container create mounting a volume whose discard is pending", () => {
  it("answers 404 to a source an unnamed create left with its insert pending, sending no inspect", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // The name the fake daemon gives its first unnamed volume create.
    const name = createHash("sha256").update("volume-1").digest("hex");
    const written = Promise.withResolvers<void>();
    h.volumes.record.mockReturnValueOnce(
      new ResultAsync(
        written.promise.then(() =>
          errAsync<TaskVolumeRow, VolumeRecordFailed>({ kind: "record_failed" }),
        ),
      ),
    );
    try {
      const cutOff = h.send("POST", "/volumes/create", "{}");
      await until(() => h.volumes.record.mock.calls.length === 1);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await cutOff).status).toBe(502);
    } finally {
      vi.useRealTimers();
    }
    // The cut-off insert committed, so the task's rows name the volume.
    h.volumes.forTask.mockReturnValue(
      okAsync([...TASK_VOLUME_ROWS, { ...OWN_VOLUME_ROW, dockerId: name }]),
    );

    const r = await create({ HostConfig: { Binds: [`${name}:/data`] } });
    written.resolve();

    expect(r.status, r.body).toBe(404);
    expect(message(r)).toBe(`get ${name}: no such volume`);
    expect(lookups().filter((line) => line.includes(name))).toEqual([]);
    expect(h.received().filter((line) => line.startsWith("POST /containers"))).toEqual([]);
  });
});

describe("compose's recorded container requests", () => {
  const COMPOSE_NETWORK = { id: COMPOSE_NETWORK_ID, name: "capproj_backend" };
  const COMPOSE_VOLUME = { name: "capproj_data", labels: OWN_VOLUME.labels };
  const COMPOSE_CONTAINER = { id: COMPOSE_CONTAINER_ID, name: "capproj-app-1", labels: {} };
  const COMPOSE_ROW: TaskContainerRow = {
    id: "019d0000-0000-7000-8000-00000000c00c",
    dockerId: COMPOSE_CONTAINER_ID,
    parentId: TASK_ROWS[0]?.id ?? null,
    depth: 1,
    status: "starting",
  };
  const VOLUME_ROW: TaskVolumeRow = {
    ...OWN_VOLUME_ROW,
    id: "019d0000-0000-7000-8000-0000000e0c0",
    dockerId: COMPOSE_VOLUME.name,
  };

  it("replays compose's create, inspect, stop and forced remove through the proxy", async () => {
    const api = dockerApi({
      images: new Map([["busybox:latest", { id: `sha256:${"f".repeat(64)}`, env: [] }]]),
      containers: [OWN, CHILD, COMPOSE_CONTAINER],
      networks: [BRIDGE_NETWORK, COMPOSE_NETWORK],
      volumes: [COMPOSE_VOLUME],
      arch: "amd64",
      bridgeGateway: "172.17.0.1",
      rootless: false,
    });
    h.daemon.setResponder((req, res, raw) =>
      req.url.startsWith("/v1.56/containers/create")
        ? respondJson(res, 201, { Id: COMPOSE_CONTAINER_ID, Warnings: [] })
        : api(req, res, raw),
    );
    h.networks.forTask.mockReturnValue(
      okAsync([{ id: OWN_NETWORK_ROW.id, dockerId: COMPOSE_NETWORK_ID }]),
    );
    h.volumes.forTask.mockReturnValue(okAsync([VOLUME_ROW]));
    h.rows.forTask.mockImplementation(() =>
      okAsync(h.children.record.mock.calls.length > 0 ? [...TASK_ROWS, COMPOSE_ROW] : TASK_ROWS),
    );

    const { method, path, headers, body } = COMPOSE_CONTAINER_CREATE_REQUEST;
    const created = await h.send(method, path, body, headers);

    expect(created.status, created.body).toBe(201);
    const sent = ForwardedSchema.parse(
      JSON.parse(
        expectDefined(
          h.daemon.requests().find((r) => r.url.startsWith("/v1.56/containers/create")),
          "the forwarded create",
        ).body,
      ),
    );
    expect(sent.HostConfig).toMatchObject({
      NetworkMode: COMPOSE_NETWORK_ID,
      Binds: ["capproj_data:/data:rw"],
    });
    expect(sent.NetworkingConfig).toEqual({
      EndpointsConfig: { [COMPOSE_NETWORK_ID]: { Aliases: ["capproj-app-1", "app"] } },
    });
    expect(h.received()).toEqual([
      "GET /images/busybox:latest/json",
      "GET /networks/capproj_backend",
      "GET /v1.56/volumes/capproj_data",
      "POST /v1.56/containers/create?name=capproj-app-1",
    ]);

    const inspected = await h.send(
      COMPOSE_CONTAINER_INSPECT_REQUEST.method,
      COMPOSE_CONTAINER_INSPECT_REQUEST.path,
      undefined,
      COMPOSE_CONTAINER_INSPECT_REQUEST.headers,
    );
    expect(inspected.status, inspected.body).toBe(200);
    for (const request of COMPOSE_DOWN_CONTAINER_REQUESTS) {
      const r = await h.send(request.method, request.path, undefined, request.headers);
      expect(r.status, `${request.method} ${request.path}: ${r.body}`).toBeLessThan(300);
    }
    expect(h.received()).toEqual(
      expect.arrayContaining([
        `POST /v1.56/containers/${COMPOSE_CONTAINER_ID}/stop`,
        `DELETE /v1.56/containers/${COMPOSE_CONTAINER_ID}?force=1&v=true`,
      ]),
    );
    expect(h.children.record).toHaveBeenCalledWith(
      expect.objectContaining({ dockerId: COMPOSE_CONTAINER_ID, rootTaskId: SCOPE.taskId }),
      expect.anything(),
    );
  });
});
