import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import type { DockerFacade, DockerNetwork } from "./docker-facade.js";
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

function setup(remove: () => Promise<unknown>) {
  const network = mock<DockerNetwork>();
  network.remove.mockImplementation(remove);
  const docker = mock<DockerFacade>();
  docker.getNetwork.mockReturnValue(network);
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
