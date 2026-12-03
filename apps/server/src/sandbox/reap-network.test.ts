import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import type { DockerFacade, DockerNetwork, ListedNetwork } from "./docker-facade.js";
import { reapDiscoveredNetwork, reapNetwork } from "./reap-network.js";
import type { NetworkRow, SandboxStore } from "./store/index.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);
const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const INSTANCE_ID = "019d0000-0000-7000-8000-000000000002";

function daemonError(statusCode: number): Error {
  return Object.assign(new Error(`daemon ${statusCode}`), { statusCode });
}

/** A Postgres error as the driver raises it: a SQLSTATE in `code`. */
function storeError(): Error {
  return Object.assign(new Error("terminating connection"), { code: "57P01" });
}

function listed(id: string): ListedNetwork {
  return { Id: id, Created: "2026-04-27T11:00:00Z", Labels: {} };
}

/** A daemon whose network `net-1` is listed by its id and removes as `remove` does. */
function setup(remove: () => Promise<unknown>) {
  return setupWithLookup(remove, async () => [listed("net-1")]);
}

/** As `setup`, with the listing by id answering `lookup`. */
function setupWithLookup(remove: () => Promise<unknown>, lookup: () => Promise<ListedNetwork[]>) {
  const network = mock<DockerNetwork>();
  network.remove.mockImplementation(remove);
  const docker = mock<DockerFacade>();
  docker.getNetwork.mockReturnValue(network);
  docker.listNetworks.mockImplementation(lookup);
  const store = mock<SandboxStore>();
  store.transitionNetworkStatus.mockResolvedValue({ kind: "transitioned" });
  return { deps: { docker, store, runInTx: fakeRunInTx }, docker, network, store };
}

const ROW: NetworkRow = {
  id: "row-n",
  dockerId: "net-1",
  parentId: null,
  rootTaskId: TASK_ID,
  depth: 1,
  labels: {},
  status: "created",
  reapedReason: null,
  ttlExpiresAt: new Date(),
  instanceId: INSTANCE_ID,
  createdAt: new Date(),
};

describe("reapNetwork", () => {
  it("removes the network under a bounded signal, then transitions the row", async () => {
    const { deps, network, store } = setup(async () => undefined);

    const result = await reapNetwork(deps, {
      id: "row-n",
      dockerId: "net-1",
      reason: "ttl_expired",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "reaped" });
    expect(network.remove).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
    expect(store.transitionNetworkStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-n",
      reason: "ttl_expired",
    });
  });

  it("looks the network up by its exact id under a bounded signal before removing it", async () => {
    const { deps, docker, network } = setup(async () => undefined);

    await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(docker.listNetworks).toHaveBeenCalledWith({
      filters: { id: ["net-1"] },
      abortSignal: expect.any(AbortSignal),
    });
    expect(network.remove).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no network has its id", async () => []],
    ["only a network whose id it prefixes", async () => [listed("net-1-other")]],
  ])("moves the row to gone and removes nothing when %s", async (_label, lookup) => {
    const { deps, docker, store } = setupWithLookup(async () => undefined, lookup);

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
    expect(store.transitionNetworkStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-n",
      reason: "gone",
    });
  });

  it("returns daemon_failed when the lookup fails, removing nothing", async () => {
    const { deps, docker, store } = setupWithLookup(
      async () => undefined,
      async () => {
        throw daemonError(500);
      },
    );

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "daemon_failed", op: "list" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
    expect(store.transitionNetworkStatus).not.toHaveBeenCalled();
  });

  it("returns gone when another path reaped the row before its gone transition", async () => {
    const { deps, docker, store } = setupWithLookup(
      async () => undefined,
      async () => [],
    );
    store.transitionNetworkStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
  });

  it("returns store_failed when the gone transition fails in the store", async () => {
    const { deps, docker, store } = setupWithLookup(
      async () => undefined,
      async () => [],
    );
    store.transitionNetworkStatus.mockRejectedValue(storeError());

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
  });

  it("counts a 404 as removed", async () => {
    const { deps, store } = setup(async () => {
      throw daemonError(404);
    });

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrap()).toEqual({ kind: "reaped" });
    expect(store.transitionNetworkStatus).toHaveBeenCalledTimes(1);
  });

  it("returns in_use on a 403 and leaves the row", async () => {
    const { deps, store } = setup(async () => {
      throw daemonError(403);
    });

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrap()).toEqual({ kind: "in_use" });
    expect(store.transitionNetworkStatus).not.toHaveBeenCalled();
  });

  it("returns daemon_failed on any other refusal, or a cut-off with no status, and leaves the row", async () => {
    for (const thrown of [daemonError(500), new DOMException("timed out", "TimeoutError")]) {
      const { deps, store } = setup(async () => {
        throw thrown;
      });

      const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

      expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "daemon_failed", op: "remove" });
      expect(store.transitionNetworkStatus).not.toHaveBeenCalled();
    }
  });

  it("returns stale when another path reaped the row first", async () => {
    const { deps, store } = setup(async () => undefined);
    store.transitionNetworkStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    const result = await reapNetwork(deps, { id: "row-n", dockerId: "net-1", reason: "cascade" });

    expect(result._unsafeUnwrap()).toEqual({ kind: "stale", status: "reaped" });
  });

  it("returns store_failed when the transition fails in the store, and rethrows a bug", async () => {
    const failing = setup(async () => undefined);
    failing.store.transitionNetworkStatus.mockRejectedValue(storeError());
    const result = await reapNetwork(failing.deps, {
      id: "row-n",
      dockerId: "net-1",
      reason: "cascade",
    });
    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed" });

    const buggy = setup(async () => undefined);
    buggy.store.transitionNetworkStatus.mockRejectedValue(new TypeError("not a function"));
    await expect(
      reapNetwork(buggy.deps, { id: "row-n", dockerId: "net-1", reason: "cascade" }),
    ).rejects.toThrow(TypeError);
  });
});

describe("reapDiscoveredNetwork", () => {
  it("removes a rowless network and writes nothing", async () => {
    const { deps, store } = setup(async () => undefined);

    const result = await reapDiscoveredNetwork(deps, {
      dockerId: "net-1",
      row: undefined,
      reason: "dead_instance",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(store.transitionNetworkStatus).not.toHaveBeenCalled();
  });

  it("reaps the row of a network it removed, counting a row reaped meanwhile as removed", async () => {
    const { deps, store } = setup(async () => undefined);
    store.transitionNetworkStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    const result = await reapDiscoveredNetwork(deps, {
      dockerId: "net-1",
      row: ROW,
      reason: "crash_reconcile",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(store.transitionNetworkStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-n",
      reason: "crash_reconcile",
    });
  });

  it("returns gone and removes nothing when the listed network no longer has its id", async () => {
    const { deps, docker, store } = setupWithLookup(
      async () => undefined,
      async () => [],
    );

    const result = await reapDiscoveredNetwork(deps, {
      dockerId: "net-1",
      row: undefined,
      reason: "dead_instance",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
    expect(store.transitionNetworkStatus).not.toHaveBeenCalled();
  });

  it("moves a row whose network no longer has its id to gone, removing nothing", async () => {
    const { deps, docker, store } = setupWithLookup(
      async () => undefined,
      async () => [],
    );

    const result = await reapDiscoveredNetwork(deps, {
      dockerId: "net-1",
      row: ROW,
      reason: "dead_instance",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
    expect(store.transitionNetworkStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-n",
      reason: "gone",
    });
  });

  it("returns gone, not removed, when another path reaped the row of an absent network first", async () => {
    const { deps, docker, store } = setupWithLookup(
      async () => undefined,
      async () => [],
    );
    store.transitionNetworkStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    const result = await reapDiscoveredNetwork(deps, {
      dockerId: "net-1",
      row: ROW,
      reason: "dead_instance",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(docker.getNetwork).not.toHaveBeenCalled();
  });

  it("returns in_use on a 403", async () => {
    const { deps } = setup(async () => {
      throw daemonError(403);
    });

    const result = await reapDiscoveredNetwork(deps, {
      dockerId: "net-1",
      row: undefined,
      reason: "dead_instance",
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "in_use" });
  });
});
