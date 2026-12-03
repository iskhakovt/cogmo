import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import { discardUnnamedVolume } from "./discard-unnamed-volume.js";
import type { DockerFacade, DockerVolume, VolumeInspect } from "./docker-facade.js";
import type { SandboxStore, VolumeRow } from "./store/index.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);
const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const INSTANCE_ID = "019d0000-0000-7000-8000-000000000002";
const OTHER = "019d0000-0000-7000-8000-0000000000ff";
const NAME = "a".repeat(64);
const VOLUME = { dockerId: NAME, rootTaskId: TASK_ID, instanceId: INSTANCE_ID };
const ARGS = { held: { name: NAME }, volume: VOLUME };
const OWN_LABELS = { "cogmo.root_task": TASK_ID, "cogmo.instance": INSTANCE_ID };

function daemonError(statusCode: number): Error {
  return Object.assign(new Error(`daemon ${statusCode}`), { statusCode });
}

function row(rootTaskId: string): VolumeRow {
  return {
    id: "row-v",
    dockerId: NAME,
    parentId: null,
    rootTaskId,
    depth: 1,
    labels: {},
    status: "created",
    reapedReason: null,
    ttlExpiresAt: new Date("2026-04-27T12:00:00Z"),
    instanceId: INSTANCE_ID,
    createdAt: new Date("2026-04-27T11:00:00Z"),
  };
}

function setup(opts: {
  inspect: () => Promise<VolumeInspect>;
  remove?: () => Promise<unknown>;
  stored: VolumeRow | undefined;
}) {
  const volume = mock<DockerVolume>();
  volume.inspect.mockImplementation(opts.inspect);
  volume.remove.mockImplementation(opts.remove ?? (async () => undefined));
  const docker = mock<DockerFacade>();
  docker.getVolume.mockReturnValue(volume);
  const store = mock<SandboxStore>();
  store.getVolumeByDockerId.mockResolvedValue(opts.stored);
  store.transitionVolumeStatus.mockResolvedValue({ kind: "transitioned" });
  return { deps: { docker, store, runInTx: fakeRunInTx }, volume, store };
}

const present = (labels: Record<string, string> | null) => async (): Promise<VolumeInspect> => ({
  Name: NAME,
  Labels: labels,
});

describe("discardUnnamedVolume", () => {
  it("removes the task's volume and moves its row to gone", async () => {
    const { deps, volume, store } = setup({ inspect: present(OWN_LABELS), stored: row(TASK_ID) });

    const result = await discardUnnamedVolume(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(volume.remove).toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "gone",
    });
  });

  it("removes a volume no row records, writing nothing", async () => {
    const { deps, volume, store } = setup({ inspect: present(OWN_LABELS), stored: undefined });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(volume.remove).toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("leaves another task's row of the name untouched", async () => {
    const { deps, store } = setup({ inspect: present(OWN_LABELS), stored: row(OTHER) });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["another task", { ...OWN_LABELS, "cogmo.root_task": OTHER }],
    ["another instance", { ...OWN_LABELS, "cogmo.instance": OTHER }],
    ["no labels", null],
  ])("keeps a volume labelled for %s and supersedes the task's row", async (_l, labels) => {
    const { deps, volume, store } = setup({ inspect: present(labels), stored: row(TASK_ID) });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({
      kind: "not_owned",
    });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "superseded",
    });
  });

  it("keeps a volume labelled for another task with no row of the task, writing nothing", async () => {
    const { deps, volume, store } = setup({
      inspect: present({ ...OWN_LABELS, "cogmo.root_task": OTHER }),
      stored: row(OTHER),
    });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({
      kind: "not_owned",
    });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns store_failed when the row's transition fails, the volume already removed", async () => {
    const { deps, volume, store } = setup({ inspect: present(OWN_LABELS), stored: row(TASK_ID) });
    store.transitionVolumeStatus.mockRejectedValue(
      Object.assign(new Error("terminating connection"), { code: "57P01" }),
    );

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrapErr().kind).toBe("store_failed");
    expect(volume.remove).toHaveBeenCalled();
  });

  it("answers removed when another path reaped the row first", async () => {
    const { deps, store } = setup({ inspect: present(OWN_LABELS), stored: row(TASK_ID) });
    store.transitionVolumeStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "removed" });
  });

  it("moves the row to gone on an inspect 404, removing nothing", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => {
        throw daemonError(404);
      },
      stored: row(TASK_ID),
    });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "gone",
    });
  });

  it("returns in_use on a remove 409, leaving the row", async () => {
    const { deps, store } = setup({
      inspect: present(OWN_LABELS),
      remove: async () => {
        throw daemonError(409);
      },
      stored: row(TASK_ID),
    });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "in_use" });
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it.each<[string, () => Promise<VolumeInspect>]>([
    ["an inspect naming another volume", async () => ({ Name: "other", Labels: OWN_LABELS })],
    [
      "an inspect refusal",
      async () => {
        throw daemonError(500);
      },
    ],
  ])("returns daemon_failed for %s, removing and writing nothing", async (_l, inspect) => {
    const { deps, volume, store } = setup({ inspect, stored: row(TASK_ID) });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrapErr()).toMatchObject({
      kind: "daemon_failed",
      op: "inspect",
    });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns daemon_failed for a remove refusal, leaving the row", async () => {
    const { deps, store } = setup({
      inspect: present(OWN_LABELS),
      remove: async () => {
        throw daemonError(500);
      },
      stored: row(TASK_ID),
    });

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrapErr()).toMatchObject({
      kind: "daemon_failed",
      op: "remove",
    });
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns store_failed when the row read fails, inspecting nothing", async () => {
    const { deps, volume, store } = setup({ inspect: present(OWN_LABELS), stored: undefined });
    store.getVolumeByDockerId.mockRejectedValue(
      Object.assign(new Error("terminating connection"), { code: "57P01" }),
    );

    expect((await discardUnnamedVolume(deps, ARGS))._unsafeUnwrapErr().kind).toBe("store_failed");
    expect(volume.inspect).not.toHaveBeenCalled();
  });

  it("throws when called without the name's lock", async () => {
    const { deps } = setup({ inspect: present(OWN_LABELS), stored: undefined });

    await expect(
      discardUnnamedVolume(deps, { held: { name: "other" }, volume: VOLUME }),
    ).rejects.toThrow(/under other's lock/);
  });
});
