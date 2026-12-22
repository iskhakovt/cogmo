import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import type { Database, Transactor } from "../db/index.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import type { DockerFacade, DockerNetwork } from "./docker-facade.js";
import { insertTaskNetwork } from "./insert-task-network.js";
import type { NetworkRecord } from "./proxy/index.js";
import { DrizzleSandboxStore } from "./store/index.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../logger.js", () => ({ logger: { child: () => log } }));

const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const TTL = new Date("2026-12-01T00:00:00.000Z");

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleSandboxStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

function stubDocker(): { docker: DockerFacade; network: ReturnType<typeof mock<DockerNetwork>> } {
  const network = mock<DockerNetwork>();
  network.remove.mockResolvedValue(undefined);
  const docker = mock<DockerFacade>();
  docker.getNetwork.mockReturnValue(network);
  // The daemon has a network under every id the lookup asks for.
  docker.listNetworks.mockImplementation(async (opts) =>
    listedIds(opts?.filters).map((Id) => ({ Id, Created: "", Labels: {} })),
  );
  return { docker, network };
}

const NO_CUT_OFF = new AbortController().signal;

function listedIds(filters: unknown): string[] {
  const parsed = z.object({ id: z.array(z.string()) }).safeParse(filters);
  return parsed.success ? parsed.data.id : [];
}

/** A record of `dockerId` under a fresh depth-0 row of the task on a fresh instance. */
async function recordOf(dockerId: string): Promise<NetworkRecord> {
  const instance = await tx((trx) => insertSandboxInstance(trx, { host: "h", pid: 1 }));
  const parent = await tx((trx) =>
    store.insertContainer(trx, {
      dockerId: `task-container-${dockerId}`,
      parentId: null,
      rootTaskId: TASK_ID,
      depth: 0,
      image: "devbase",
      runtime: "runc",
      labels: {},
      resourceLimits: { cpus: 1, memory_bytes: 1024 ** 3, pids: 64 },
      ttlExpiresAt: TTL,
      instanceId: instance.id,
    }),
  );
  return {
    dockerId,
    parentId: parent.id,
    rootTaskId: TASK_ID,
    depth: 1,
    labels: { "cogmo.managed": "true" },
    ttlExpiresAt: TTL,
    instanceId: instance.id,
  };
}

describe("insertTaskNetwork", () => {
  it("is cut_off and removes the network once when the cut-off aborts during the insert", async () => {
    const { docker, network } = stubDocker();
    const record = await recordOf("net-a");
    const held = Promise.withResolvers<void>();
    const gated: Transactor = async (cb) => {
      await held.promise;
      return tx(cb);
    };
    const cutOff = new AbortController();

    const inserting = insertTaskNetwork({ store, runInTx: gated, docker }, record, cutOff.signal);
    cutOff.abort(new Error("the socket was torn down"));
    const inserted = await inserting;
    held.resolve();

    expect(inserted._unsafeUnwrapErr()).toEqual({ kind: "cut_off" });
    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
    expect(docker.getNetwork).toHaveBeenCalledWith("net-a");
  });

  it("rethrows a failure that is not the store's, and still removes the network", async () => {
    const { docker, network } = stubDocker();
    const record = await recordOf("net-b");
    const removal = Promise.withResolvers<void>();
    network.remove.mockReturnValue(removal.promise);
    const bug = Object.assign(new TypeError("The argument must be of type string"), {
      code: "ERR_INVALID_ARG_TYPE",
    });
    const misuse: Transactor = () => Promise.reject(bug);

    await expect(
      insertTaskNetwork({ store, runInTx: misuse, docker }, record, NO_CUT_OFF),
    ).rejects.toBe(bug);

    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
    removal.resolve();
  });

  it("is record_failed, removing the network once, when the store fails the insert", async () => {
    const { docker, network } = stubDocker();
    const record = await recordOf("net-c");
    const failing: Transactor = () =>
      Promise.reject(Object.assign(new Error("connection reset"), { code: "ECONNRESET" }));

    const inserted = await insertTaskNetwork(
      { store, runInTx: failing, docker },
      record,
      NO_CUT_OFF,
    );

    expect(inserted._unsafeUnwrapErr()).toEqual({ kind: "record_failed" });
    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
  });

  it("takes a removal's 404 as the network gone, logging nothing", async () => {
    const { docker, network } = stubDocker();
    network.remove.mockRejectedValue(
      Object.assign(new Error("no such network"), { statusCode: 404 }),
    );
    const cutOff = new AbortController();
    cutOff.abort(new Error("deadline"));

    const inserted = await insertTaskNetwork(
      { store, runInTx: tx, docker },
      await recordOf("net-d"),
      cutOff.signal,
    );

    expect(inserted._unsafeUnwrapErr()).toEqual({ kind: "cut_off" });
    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining("orphan pass"),
    );
  });

  it("removes nothing when no network has the exact id, so a network named that id is left", async () => {
    const { docker, network } = stubDocker();
    // The daemon's id filter matches prefixes; none of these is the exact id.
    vi.mocked(docker.listNetworks).mockResolvedValue([
      { Id: "net-e-longer", Created: "", Labels: {} },
    ]);
    const cutOff = new AbortController();
    cutOff.abort(new Error("deadline"));

    await insertTaskNetwork({ store, runInTx: tx, docker }, await recordOf("net-e"), cutOff.signal);

    await vi.waitFor(() =>
      expect(docker.listNetworks).toHaveBeenCalledWith(
        expect.objectContaining({ filters: { id: ["net-e"] } }),
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(network.remove).not.toHaveBeenCalled();
  });

  it("logs a network the daemon refuses to remove as in use", async () => {
    const { docker, network } = stubDocker();
    network.remove.mockRejectedValue(
      Object.assign(new Error("active endpoints"), { statusCode: 403 }),
    );
    const cutOff = new AbortController();
    cutOff.abort(new Error("deadline"));

    const inserted = await insertTaskNetwork(
      { store, runInTx: tx, docker },
      await recordOf("net-f"),
      cutOff.signal,
    );

    expect(inserted._unsafeUnwrapErr()).toEqual({ kind: "cut_off" });
    await vi.waitFor(() =>
      expect(log.warn).toHaveBeenCalledWith(
        { dockerId: "net-f" },
        "the daemon refused the rowless network's removal as in use",
      ),
    );
  });

  it("leaves a late-committing row created over the network when the removal is refused", async () => {
    const { docker, network } = stubDocker();
    network.remove.mockRejectedValue(
      Object.assign(new Error("active endpoints"), { statusCode: 403 }),
    );
    const record = await recordOf("net-g");
    const held = Promise.withResolvers<void>();
    const gated: Transactor = async (cb) => {
      await held.promise;
      return tx(cb);
    };
    const cutOff = new AbortController();

    const inserting = insertTaskNetwork({ store, runInTx: gated, docker }, record, cutOff.signal);
    cutOff.abort(new Error("the socket was torn down"));
    const inserted = await inserting;
    held.resolve();

    expect(inserted._unsafeUnwrapErr()).toEqual({ kind: "cut_off" });
    await vi.waitFor(async () =>
      expect(await tx((trx) => store.getNetworkByDockerId(trx, "net-g"))).toMatchObject({
        status: "created",
      }),
    );
    await vi.waitFor(() => expect(network.remove).toHaveBeenCalledTimes(1));
    expect(log.warn).toHaveBeenCalledWith(
      { dockerId: "net-g" },
      "the daemon refused the rowless network's removal as in use",
    );
  });
});
