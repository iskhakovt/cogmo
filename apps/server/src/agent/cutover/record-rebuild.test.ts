import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import type { Database, Transactor } from "../../db/index.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleCutoverStore } from "../store/cutovers.js";
import { orchestrationCutovers } from "../store/schema.js";
import { type RebuildNamespace, type RecordRebuildDeps, recordRebuild } from "./record-rebuild.js";

const OLD = "namespace-1";
const NEW = "namespace-2";
const COUNTS = [{ step: "held-turn", count: 2 }];

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleCutoverStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});
afterEach(() => truncateAll(db));
afterAll(() => close());

const rows = () =>
  db
    .select({
      kind: orchestrationCutovers.kind,
      status: orchestrationCutovers.status,
      namespaceId: orchestrationCutovers.namespaceId,
    })
    .from(orchestrationCutovers)
    .orderBy(orchestrationCutovers.id);

/** The move from Inngest, onto {@link OLD}, in `status`. */
async function handedOver(status: "rearming" | "done"): Promise<void> {
  await db
    .insert(orchestrationCutovers)
    .values({ kind: "inngest_to_temporal", status, namespaceId: OLD });
}

function setup(namespaceId: string) {
  const held = { lock: false };
  const bootstrapLock: BootstrapLock = async (fn) => {
    held.lock = true;
    return fn().finally(() => {
      held.lock = false;
    });
  };
  const contents = vi
    .fn<RebuildNamespace["contents"]>()
    .mockResolvedValue(ok({ workflows: 0, schedules: 0 }));
  const countServeConnections = vi
    .fn<RecordRebuildDeps["countServeConnections"]>()
    .mockResolvedValue(0);
  const connect = vi.fn();
  const deps: RecordRebuildDeps = {
    bootstrapLock,
    runInTx: tx,
    store,
    withNamespace: async (use) => {
      expect(held.lock).toBe(true);
      connect();
      return ok(await use({ id: namespaceId, contents }));
    },
    countServeConnections,
    countWork: vi.fn(async () => COUNTS),
  };
  return { deps, contents, countServeConnections, connect };
}

describe("recordRebuild", () => {
  it.each(["rearming", "done"] as const)(
    "supersedes a %s row and records the new namespace, with the counts of a rebuild's work",
    async (status) => {
      await handedOver(status);
      const { deps } = setup(NEW);

      expect((await recordRebuild(deps))._unsafeUnwrap()).toEqual({
        kind: "recorded",
        cutoverId: expect.any(String),
        namespaceId: NEW,
        counts: COUNTS,
      });

      expect(await rows()).toEqual([
        { kind: "inngest_to_temporal", status: "superseded", namespaceId: OLD },
        { kind: "temporal_rebuild", status: "rearming", namespaceId: NEW },
      ]);
      expect(deps.countWork).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ reach: { kind: "last_day" } }),
      );
    },
  );

  it("run again before a boot, answers already recorded and writes nothing", async () => {
    await handedOver("done");
    const { deps, contents } = setup(NEW);
    await recordRebuild(deps);
    // Whatever visibility says of a namespace the row names already.
    contents.mockResolvedValue(ok({ workflows: 1, schedules: 0 }));
    const before = await rows();

    expect(await recordRebuild(deps)).toEqual(ok({ kind: "already_recorded", namespaceId: NEW }));

    expect(await rows()).toEqual(before);
  });

  it("two at once record one rebuild", async () => {
    await handedOver("done");
    const outcomes = await Promise.all([
      recordRebuild(setup(NEW).deps),
      recordRebuild(setup(NEW).deps),
    ]);

    expect(outcomes.map((o) => o._unsafeUnwrap().kind).sort()).toEqual([
      "already_recorded",
      "recorded",
    ]);
    expect(await rows()).toHaveLength(2);
  });

  it("refuses a database never handed over", async () => {
    expect(await recordRebuild(setup(NEW).deps)).toEqual(err({ kind: "never_handed_over" }));
    expect(await rows()).toEqual([]);
  });

  it("refuses beside a running serve, whichever row is current", async () => {
    await handedOver("done");
    const { deps, countServeConnections, contents } = setup(NEW);
    countServeConnections.mockResolvedValue(1);
    const before = await rows();

    expect(await recordRebuild(deps)).toEqual(err({ kind: "serve_running" }));

    expect(contents).not.toHaveBeenCalled();
    expect(await rows()).toEqual(before);
  });

  it("refuses the namespace that holds the live work", async () => {
    await handedOver("done");
    const before = await rows();

    expect(await recordRebuild(setup(OLD).deps)).toEqual(
      err({ kind: "namespace_in_force", namespaceId: OLD }),
    );
    expect(await rows()).toEqual(before);
  });

  it("refuses a namespace an earlier rebuild left", async () => {
    await handedOver("done");
    await recordRebuild(setup(NEW).deps);
    const before = await rows();

    expect(await recordRebuild(setup(OLD).deps)).toEqual(
      err({ kind: "namespace_superseded", namespaceId: OLD }),
    );
    expect(await rows()).toEqual(before);
  });

  it.each([
    { workflows: 1, schedules: 0 },
    { workflows: 0, schedules: 1 },
  ])("refuses a namespace that holds %j", async (held) => {
    await handedOver("done");
    const { deps, contents } = setup(NEW);
    contents.mockResolvedValue(ok(held));
    const before = await rows();

    expect(await recordRebuild(deps)).toEqual(
      err({ kind: "namespace_not_empty", namespaceId: NEW, ...held }),
    );
    expect(await rows()).toEqual(before);
  });

  it("writes nothing when Temporal can't count the namespace, or can't be used", async () => {
    await handedOver("done");
    const { deps, contents } = setup(NEW);
    const unreadable = { kind: "namespace_unreadable" as const, reason: "not found" };
    contents.mockResolvedValue(err(unreadable));
    const unusable = { kind: "temporal_unusable" as const, reason: "unreachable" };
    const before = await rows();

    expect(await recordRebuild(deps)).toEqual(err(unreadable));
    expect(await recordRebuild({ ...deps, withNamespace: async () => err(unusable) })).toEqual(
      err(unusable),
    );
    expect(await rows()).toEqual(before);
  });

  it("leaves the old row current when it dies before its commit", async () => {
    await handedOver("done");
    const { deps } = setup(NEW);
    const before = await rows();

    await expect(
      recordRebuild({ ...deps, countWork: () => Promise.reject(new Error("killed")) }),
    ).rejects.toThrow("killed");
    expect(await rows()).toEqual(before);
  });

  it("decides again when the current row moved after it was read", async () => {
    await handedOver("rearming");
    const { deps, contents } = setup(NEW);
    // Another process, past a lost lock, finishes the re-arm meanwhile.
    contents.mockImplementationOnce(async () => {
      await db.update(orchestrationCutovers).set({ status: "done" });
      return ok({ workflows: 0, schedules: 0 });
    });

    expect((await recordRebuild(deps))._unsafeUnwrap().kind).toBe("recorded");

    expect(contents).toHaveBeenCalledTimes(2);
    expect((await rows()).map(({ status }) => status)).toEqual(["superseded", "rearming"]);
  });

  it("keeps the old row current and decides again when another row took the namespace after the read", async () => {
    await handedOver("done");
    const { deps, contents } = setup(NEW);
    // Another process, past a lost lock, records a rebuild onto it and leaves it.
    contents.mockImplementationOnce(async () => {
      await db
        .insert(orchestrationCutovers)
        .values({ kind: "temporal_rebuild", status: "superseded", namespaceId: NEW });
      return ok({ workflows: 0, schedules: 0 });
    });

    expect(await recordRebuild(deps)).toEqual(
      err({ kind: "namespace_superseded", namespaceId: NEW }),
    );

    expect(await rows()).toEqual([
      { kind: "inngest_to_temporal", status: "done", namespaceId: OLD },
      { kind: "temporal_rebuild", status: "superseded", namespaceId: NEW },
    ]);
    expect(deps.countWork).not.toHaveBeenCalled();
  });

  it("refuses when a serve took over a lost lock and finished the re-arm", async () => {
    await handedOver("rearming");
    const { deps, contents, countServeConnections } = setup(NEW);
    contents.mockImplementationOnce(async () => {
      await db.update(orchestrationCutovers).set({ status: "done" });
      countServeConnections.mockResolvedValue(1);
      return ok({ workflows: 0, schedules: 0 });
    });

    expect(await recordRebuild(deps)).toEqual(err({ kind: "serve_running" }));

    expect(await rows()).toEqual([
      { kind: "inngest_to_temporal", status: "done", namespaceId: OLD },
    ]);
  });
});
