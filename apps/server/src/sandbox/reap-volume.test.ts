import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../db/index.js";
import type { DockerFacade, DockerVolume, VolumeInspect } from "./docker-facade.js";
import { reapListedVolume, reapVolume } from "./reap-volume.js";
import type { SandboxStore, VolumeRow } from "./store/index.js";
import type { HeldName } from "./volume-name-lock.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);
const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const INSTANCE_ID = "019d0000-0000-7000-8000-000000000002";
const OTHER_TASK = "019d0000-0000-7000-8000-0000000000ff";
const HELD: HeldName = { name: "data" };

function daemonError(statusCode: number): Error {
  return Object.assign(new Error(`daemon ${statusCode}`), { statusCode });
}

function storeError(): Error {
  return Object.assign(new Error("terminating connection"), { code: "57P01" });
}

function row(status: VolumeRow["status"]): VolumeRow {
  return {
    id: "row-v",
    dockerId: "data",
    parentId: null,
    rootTaskId: TASK_ID,
    depth: 1,
    labels: {},
    status,
    reapedReason: status === "reaped" ? "cascade" : null,
    ttlExpiresAt: new Date("2026-04-27T12:00:00Z"),
    instanceId: INSTANCE_ID,
    createdAt: new Date("2026-04-27T11:00:00Z"),
  };
}

function inspected(labels: Record<string, string> | null): VolumeInspect {
  return { Name: "data", Labels: labels, CreatedAt: "2026-04-27T11:00:00Z" };
}

const OWN_LABELS = {
  "cogmo.managed": "true",
  "cogmo.root_task": TASK_ID,
  "cogmo.instance": INSTANCE_ID,
};

/** A daemon whose volume `data` inspects as `inspect` resolves or rejects, and removes as `remove` does. */
function setup(opts: {
  inspect: () => Promise<VolumeInspect>;
  remove?: () => Promise<unknown>;
  stored?: VolumeRow | undefined;
}) {
  const volume = mock<DockerVolume>();
  volume.inspect.mockImplementation(opts.inspect);
  volume.remove.mockImplementation(opts.remove ?? (async () => undefined));
  const docker = mock<DockerFacade>();
  docker.getVolume.mockReturnValue(volume);
  const store = mock<SandboxStore>();
  store.getVolume.mockResolvedValue("stored" in opts ? opts.stored : row("created"));
  store.getVolumeByDockerId.mockResolvedValue("stored" in opts ? opts.stored : row("created"));
  store.transitionVolumeStatus.mockResolvedValue({ kind: "transitioned" });
  return { deps: { docker, store, runInTx: fakeRunInTx }, volume, store };
}

const ARGS = { id: "row-v", dockerId: "data", reason: "ttl_expired", held: HELD } as const;

describe("reapVolume", () => {
  it("removes a volume whose labels match the row, then transitions the row under its reason", async () => {
    const { deps, volume, store } = setup({ inspect: async () => inspected(OWN_LABELS) });

    const result = await reapVolume(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({ kind: "reaped" });
    expect(volume.inspect).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
    expect(volume.remove).toHaveBeenCalledWith({ abortSignal: expect.any(AbortSignal) });
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "ttl_expired",
    });
  });

  it("stops at a re-read row that is no longer created, with no daemon call", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => inspected(OWN_LABELS),
      stored: row("reaped"),
    });

    const result = await reapVolume(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({ kind: "stale", status: "reaped" });
    expect(volume.inspect).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("transitions without removing anything on an inspect 404", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => {
        throw daemonError(404);
      },
    });

    const result = await reapVolume(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({ kind: "reaped" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "ttl_expired",
    });
  });

  it("treats an inspect naming another volume as gone, removing nothing", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => ({ ...inspected(OWN_LABELS), Name: "data-other" }),
    });

    const result = await reapVolume(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({ kind: "reaped" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "ttl_expired",
    });
  });

  it.each([
    ["another task", { ...OWN_LABELS, "cogmo.root_task": OTHER_TASK }],
    ["another instance", { ...OWN_LABELS, "cogmo.instance": OTHER_TASK }],
    ["no labels", null],
  ])("supersedes the row with nothing removed when the labels name %s", async (_l, labels) => {
    const { deps, volume, store } = setup({ inspect: async () => inspected(labels) });

    const result = await reapVolume(deps, ARGS);

    expect(result._unsafeUnwrap()).toEqual({ kind: "superseded" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "superseded",
    });
  });

  it("counts a remove 404 as removed", async () => {
    const { deps } = setup({
      inspect: async () => inspected(OWN_LABELS),
      remove: async () => {
        throw daemonError(404);
      },
    });

    expect((await reapVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "reaped" });
  });

  it("returns in_use on a remove 409 and leaves the row", async () => {
    const { deps, store } = setup({
      inspect: async () => inspected(OWN_LABELS),
      remove: async () => {
        throw daemonError(409);
      },
    });

    expect((await reapVolume(deps, ARGS))._unsafeUnwrap()).toEqual({ kind: "in_use" });
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns daemon_failed on an inspect or remove refusal, leaving the row", async () => {
    const inspectFails = setup({
      inspect: async () => {
        throw daemonError(500);
      },
    });
    expect((await reapVolume(inspectFails.deps, ARGS))._unsafeUnwrapErr()).toMatchObject({
      kind: "daemon_failed",
      op: "inspect",
      statusCode: 500,
    });

    const removeFails = setup({
      inspect: async () => inspected(OWN_LABELS),
      remove: async () => {
        throw daemonError(500);
      },
    });
    expect((await reapVolume(removeFails.deps, ARGS))._unsafeUnwrapErr()).toMatchObject({
      kind: "daemon_failed",
      op: "remove",
    });
    expect(removeFails.store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns stale when another path reaped the row after the re-read", async () => {
    const { deps, store } = setup({ inspect: async () => inspected(OWN_LABELS) });
    store.transitionVolumeStatus.mockResolvedValue({ kind: "stale", status: "reaped" });

    expect((await reapVolume(deps, ARGS))._unsafeUnwrap()).toEqual({
      kind: "stale",
      status: "reaped",
    });
  });

  it("returns store_failed when the re-read or the transition fails in the store", async () => {
    const readFails = setup({ inspect: async () => inspected(OWN_LABELS) });
    readFails.store.getVolume.mockRejectedValue(storeError());
    expect((await reapVolume(readFails.deps, ARGS))._unsafeUnwrapErr()).toMatchObject({
      kind: "store_failed",
    });
    expect(readFails.volume.inspect).not.toHaveBeenCalled();

    const writeFails = setup({ inspect: async () => inspected(OWN_LABELS) });
    writeFails.store.transitionVolumeStatus.mockRejectedValue(storeError());
    expect((await reapVolume(writeFails.deps, ARGS))._unsafeUnwrapErr()).toMatchObject({
      kind: "store_failed",
    });
  });

  it("throws when called without the name's lock", async () => {
    const { deps } = setup({ inspect: async () => inspected(OWN_LABELS) });

    await expect(reapVolume(deps, { ...ARGS, held: { name: "logs" } })).rejects.toThrow(
      "logs's lock",
    );
  });
});

describe("reapListedVolume", () => {
  const LISTED = {
    name: "data",
    listedInstance: INSTANCE_ID,
    reason: "dead_instance",
    held: HELD,
  } as const;

  it("removes a volume that still qualifies on its re-inspect and reaps its created row", async () => {
    const { deps, volume, store } = setup({ inspect: async () => inspected(OWN_LABELS) });
    const seen: Array<[VolumeInspect, VolumeRow | undefined]> = [];

    const result = await reapListedVolume(deps, {
      ...LISTED,
      qualifies: (v, r) => {
        seen.push([v, r]);
        return true;
      },
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(seen).toEqual([[inspected(OWN_LABELS), row("created")]]);
    expect(store.getVolumeByDockerId).toHaveBeenCalledWith(expect.anything(), "data");
    expect(volume.remove).toHaveBeenCalledTimes(1);
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "dead_instance",
    });
  });

  it("removes a rowless volume with no write", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => inspected(OWN_LABELS),
      stored: undefined,
    });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(volume.remove).toHaveBeenCalledTimes(1);
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("leaves a volume that no longer qualifies, with nothing removed or written", async () => {
    const { deps, volume, store } = setup({ inspect: async () => inspected(OWN_LABELS) });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => false });

    expect(result._unsafeUnwrap()).toEqual({ kind: "left" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["no longer cogmo.managed", { ...OWN_LABELS, "cogmo.managed": "false" }],
    ["unlabelled", null],
    ["labelled with another instance", { ...OWN_LABELS, "cogmo.instance": OTHER_TASK }],
  ])(
    "leaves a volume replaced since the listing (%s) without judging it",
    async (_label, labels) => {
      const { deps, volume, store } = setup({ inspect: async () => inspected(labels) });
      const qualifies = vi.fn(() => true);

      const result = await reapListedVolume(deps, { ...LISTED, qualifies });

      expect(result._unsafeUnwrap()).toEqual({ kind: "left" });
      expect(qualifies).not.toHaveBeenCalled();
      expect(volume.remove).not.toHaveBeenCalled();
      expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
    },
  );

  it("returns gone with no write when the re-inspect 404s and no row holds the name", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => {
        throw daemonError(404);
      },
      stored: undefined,
    });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns store_failed when the row lookup fails, inspecting nothing", async () => {
    const { deps, volume, store } = setup({ inspect: async () => inspected(OWN_LABELS) });
    store.getVolumeByDockerId.mockRejectedValue(storeError());

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrapErr()).toMatchObject({ kind: "store_failed" });
    expect(volume.inspect).not.toHaveBeenCalled();
    expect(volume.remove).not.toHaveBeenCalled();
  });

  it("returns daemon_failed when the re-inspect fails other than 404, leaving the row", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => {
        throw daemonError(500);
      },
    });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrapErr()).toMatchObject({
      kind: "daemon_failed",
      op: "inspect",
      statusCode: 500,
    });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("returns in_use on a 409, leaving the row", async () => {
    const { deps, store } = setup({
      inspect: async () => inspected(OWN_LABELS),
      remove: async () => {
        throw daemonError(409);
      },
    });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrap()).toEqual({ kind: "in_use" });
    expect(store.transitionVolumeStatus).not.toHaveBeenCalled();
  });

  it("transitions a created row to gone when the re-inspect 404s, removing nothing", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => {
        throw daemonError(404);
      },
    });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "gone",
    });
  });

  it("treats a re-inspect naming another volume as gone, removing nothing", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => ({ ...inspected(OWN_LABELS), Name: "data-other" }),
    });

    const result = await reapListedVolume(deps, { ...LISTED, qualifies: () => true });

    expect(result._unsafeUnwrap()).toEqual({ kind: "gone" });
    expect(volume.remove).not.toHaveBeenCalled();
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "gone",
    });
  });

  it("supersedes a row whose task or instance the re-inspected labels do not name, then judges the volume as rowless", async () => {
    const { deps, volume, store } = setup({
      inspect: async () => inspected({ ...OWN_LABELS, "cogmo.root_task": OTHER_TASK }),
    });
    const rows: Array<VolumeRow | undefined> = [];

    const result = await reapListedVolume(deps, {
      ...LISTED,
      qualifies: (_v, r) => {
        rows.push(r);
        return true;
      },
    });

    expect(result._unsafeUnwrap()).toEqual({ kind: "removed" });
    expect(rows).toEqual([undefined]);
    expect(volume.remove).toHaveBeenCalledTimes(1);
    expect(store.transitionVolumeStatus).toHaveBeenCalledTimes(1);
    expect(store.transitionVolumeStatus).toHaveBeenCalledWith(expect.anything(), {
      id: "row-v",
      reason: "superseded",
    });
  });
});
