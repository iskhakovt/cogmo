import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { RebuildNamespace, RecordRebuildDeps } from "../agent/cutover/record-rebuild.js";
import type { CurrentCutover, Cutover } from "../agent/store/index.js";
import { captureIo, fakeRunInTx } from "../test/factories.js";
import { type CliIo, type LoadDeps, runCli } from "./run.js";
import { type TemporalCliDeps, temporalCli } from "./temporal.js";

const NEW = "namespace-2";

const handover = (over: Partial<Cutover>): Cutover => ({
  id: "cutover-1",
  kind: "inngest_to_temporal",
  status: "done",
  namespaceId: "namespace-1",
  createdAt: new Date("2026-12-08T12:00:00Z"),
  ...over,
});
const current = (over: Partial<CurrentCutover>): CurrentCutover => ({
  ...handover({}),
  status: "done",
  ...over,
});

/** A database handed to `namespace-1`, and an empty {@link NEW}. */
function setup() {
  const store = mock<RecordRebuildDeps["store"]>();
  store.findCurrentCutover.mockResolvedValue(current({}));
  store.findCutoverTo.mockResolvedValue(undefined);
  store.supersedeCutover.mockResolvedValue({ kind: "transitioned" });
  store.insertRebuild.mockResolvedValue(
    handover({
      id: "cutover-2",
      kind: "temporal_rebuild",
      status: "rearming",
      namespaceId: NEW,
    }),
  );
  const contents = vi
    .fn<RebuildNamespace["contents"]>()
    .mockResolvedValue(ok({ workflows: 0, schedules: 0 }));
  const rebuild: RecordRebuildDeps = {
    bootstrapLock: (fn) => fn(),
    runInTx: fakeRunInTx,
    store,
    withNamespace: async (use) => ok(await use({ id: NEW, contents })),
    countServeConnections: vi.fn(async () => 0),
    countWork: vi.fn(async () => [
      { step: "held-turn", count: 2 },
      { step: "coding-task", count: 0 },
    ]),
  };
  const loadRebuild = vi.fn(async () => rebuild);
  return { deps: { hasHandover: async () => true, loadRebuild }, store, contents, rebuild };
}

function run(deps: TemporalCliDeps, io: CliIo): Promise<number> {
  return runCli(
    temporalCli(io, async () => deps),
    ["rebuild"],
    io,
  );
}

describe("temporalCli", () => {
  it("prints help on stdout and loads nothing", async () => {
    const loadDeps = vi.fn<LoadDeps<TemporalCliDeps>>(async () => setup().deps);
    const { io, out } = captureIo();

    expect(await runCli(temporalCli(io, loadDeps), ["rebuild", "--help"], io)).toBe(0);

    expect(out.join("\n")).toContain("empty Temporal namespace");
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it("records, and prints the ids, the counts and the next step", async () => {
    const { io, out, err: errors } = captureIo();

    expect(await run(setup().deps, io)).toBe(0);

    expect(out).toEqual([
      `Recorded rebuild cutover-2 onto the Temporal namespace with id ${NEW}.`,
      "To re-arm:",
      "  held-turn: 2",
      "  coding-task: 0",
      "start serve to re-arm",
    ]);
    expect(errors).toEqual([]);
  });

  it("answers a rebuild recorded already with exit 0", async () => {
    const { deps, store } = setup();
    store.findCurrentCutover.mockResolvedValue(current({ status: "rearming", namespaceId: NEW }));
    const { io, out } = captureIo();

    expect(await run(deps, io)).toBe(0);

    expect(out).toEqual(["already recorded; start serve"]);
    expect(store.insertRebuild).not.toHaveBeenCalled();
  });

  it("refuses a database never handed over before loading, and so migrating, anything", async () => {
    const { deps } = setup();
    const { io, err: errors } = captureIo();

    expect(await run({ ...deps, hasHandover: async () => false }, io)).toBe(1);

    expect(errors.join("\n")).toMatch(/Nothing was handed to Temporal yet.*Start `serve`/);
    expect(deps.loadRebuild).not.toHaveBeenCalled();
  });

  it.each<[string, RegExp, (s: ReturnType<typeof setup>) => void]>([
    [
      "Temporal can't be used",
      /has no namespace/,
      ({ rebuild }) => {
        rebuild.withNamespace = async () =>
          err({ kind: "temporal_unusable", reason: 'Temporal has no namespace "cogmo".' });
      },
    ],
    [
      "a serve is running",
      /`serve` is running on this database/,
      ({ rebuild }) => {
        rebuild.countServeConnections = async () => 1;
      },
    ],
    [
      "the namespace holds the live work",
      /holds this database's live work.*create the namespace again/,
      ({ store }) => store.findCurrentCutover.mockResolvedValue(current({ namespaceId: NEW })),
    ],
    [
      "an earlier rebuild left the namespace",
      /An earlier rebuild left the namespace/,
      ({ store }) =>
        store.findCutoverTo.mockResolvedValue(handover({ status: "superseded", namespaceId: NEW })),
    ],
    [
      "the namespace is not empty",
      /not empty: 3 workflows and 1 Schedules/,
      ({ contents }) => contents.mockResolvedValue(ok({ workflows: 3, schedules: 1 })),
    ],
    [
      "the namespace can't be counted yet",
      /couldn't count.*not found.*run this again/,
      ({ contents }) =>
        contents.mockResolvedValue(err({ kind: "namespace_unreadable", reason: "not found" })),
    ],
  ])("refuses with exit 1 and writes nothing when %s", async (_label, message, arrange) => {
    const arranged = setup();
    arrange(arranged);
    const { io, out, err: errors } = captureIo();

    expect(await run(arranged.deps, io)).toBe(1);

    expect(errors.join("\n")).toMatch(message);
    expect(out).toEqual([]);
    expect(arranged.store.supersedeCutover).not.toHaveBeenCalled();
    expect(arranged.store.insertRebuild).not.toHaveBeenCalled();
  });

  it("lets a bug through", async () => {
    const { deps, rebuild } = setup();
    rebuild.countServeConnections = () => Promise.reject(new Error("bug"));

    await expect(run(deps, captureIo().io)).rejects.toThrow("bug");
  });
});
