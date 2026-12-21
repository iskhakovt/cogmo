import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../../db/index.js";
import { FAKE_TX, fakeRunInTx } from "../../../test/factories.js";
import type { AgedDeliveryRow, TurnRetentionStore } from "../../store/index.js";
import type { OwnerStatus, OwnerWorkflows } from "../reconcile/owner-workflows.js";
import { sweepAgedDeliveries } from "./sweep-aged-deliveries.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../../logger.js", () => ({ logger: { child: () => log } }));

const CUTOFF = new Date("2026-11-21T00:00:00.000Z");
const LIVE = new AbortController().signal;
/** The sweep's clock; each test starts it at the cutoff. */
const clock = { now: CUTOFF };
/** A deadline no test reaches unless it moves the clock. */
const FAR = new Date(CUTOFF.getTime() + 60 * 60_000);
/** One owner read's bound: short, so a read that never settles ends the test quickly. */
const READ_MS = 50;

function row(n: number, owner: string): AgedDeliveryRow {
  return { deliveryId: `delivery-${n}`, ownerWorkflowId: owner };
}

function setup(aged: ReadonlyArray<AgedDeliveryRow>, owners: Record<string, OwnerStatus>) {
  clock.now = CUTOFF;
  const store = mock<TurnRetentionStore>();
  store.listAgedDeliveries.mockImplementation(async (_tx, { afterId, limit }) =>
    aged.filter((r) => afterId === null || r.deliveryId > afterId).slice(0, limit),
  );
  store.deleteAgedDeliveries.mockImplementation(async (_tx, { deliveryIds }) => ({
    deleted: deliveryIds.length,
    owed: deliveryIds.length > 0 ? 1 : 0,
  }));
  const ownerPort = mock<OwnerWorkflows>();
  ownerPort.status.mockImplementation(async (id) => {
    const status = owners[id];
    if (status === undefined) throw new Error(`no owner ${id} in the test`);
    return status;
  });
  return {
    deps: {
      runInTx: fakeRunInTx,
      turnRetentionStore: store,
      owners: ownerPort,
      now: () => clock.now,
    },
    store,
    ownerPort,
  };
}

const closed: OwnerStatus = { kind: "closed", closedAt: new Date("2026-11-01T00:00:00.000Z") };

describe("sweepAgedDeliveries", () => {
  it("deletes rows of closed and unknown owners and keeps a running owner's", async () => {
    const { deps, store } = setup([row(1, "closed"), row(2, "running"), row(3, "unknown")], {
      closed,
      running: { kind: "running" },
      unknown: { kind: "unknown" },
    });

    const swept = await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 10,
      maxBatches: 10,
      signal: LIVE,
      deadline: FAR,
      ownerReadMs: READ_MS,
    });

    expect(swept).toEqual({ deleted: 2, owed: 1 });
    expect(store.listAgedDeliveries.mock.calls).toEqual([
      [FAKE_TX, { createdBefore: CUTOFF, afterId: null, limit: 10 }],
    ]);
    expect(store.deleteAgedDeliveries.mock.calls).toEqual([
      [FAKE_TX, { deliveryIds: ["delivery-1", "delivery-3"], createdBefore: CUTOFF }],
    ]);
  });

  it("pages past each page's last row, asks each owner once, and stops at the batch bound", async () => {
    const { deps, store, ownerPort } = setup(
      [row(1, "a"), row(2, "a"), row(3, "running"), row(4, "a"), row(5, "a")],
      { a: closed, running: { kind: "running" } },
    );

    await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 2,
      maxBatches: 2,
      signal: LIVE,
      deadline: FAR,
      ownerReadMs: READ_MS,
    });

    expect(store.listAgedDeliveries.mock.calls.map(([, page]) => page.afterId)).toEqual([
      null,
      "delivery-2",
    ]);
    expect(store.deleteAgedDeliveries.mock.calls.map(([, args]) => args.deliveryIds)).toEqual([
      ["delivery-1", "delivery-2"],
      ["delivery-4"],
    ]);
    expect(ownerPort.status.mock.calls.map(([id]) => id)).toEqual(["a", "running"]);
  });

  it("ends on a short page", async () => {
    const { deps, store } = setup([row(1, "a"), row(2, "a"), row(3, "a")], { a: closed });

    const swept = await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 2,
      maxBatches: 10,
      signal: LIVE,
      deadline: FAR,
      ownerReadMs: READ_MS,
    });

    expect(swept.deleted).toBe(3);
    expect(store.listAgedDeliveries).toHaveBeenCalledTimes(2);
  });

  it("reports each committed page that deleted an owed row, so a later failure loses no report", async () => {
    const { deps, store } = setup([row(1, "a"), row(2, "a"), row(3, "a")], { a: closed });
    store.listAgedDeliveries.mockImplementationOnce(async () => [row(1, "a"), row(2, "a")]);
    store.listAgedDeliveries.mockRejectedValueOnce(new Error("connection lost"));

    await expect(
      sweepAgedDeliveries(deps, {
        createdBefore: CUTOFF,
        batchSize: 2,
        maxBatches: 10,
        signal: LIVE,
        deadline: FAR,
        ownerReadMs: READ_MS,
      }),
    ).rejects.toThrow("connection lost");

    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { deleted: 2, owed: 1 },
      "deleted owed deliveries past retention, their owners closed or unknown",
    );
  });

  it("stops between owner reads once the signal aborts, deleting nothing of the page", async () => {
    const { deps, store, ownerPort } = setup([row(1, "a"), row(2, "b")], {
      a: closed,
      b: closed,
    });
    const cancel = new AbortController();
    ownerPort.status.mockImplementationOnce(async () => {
      cancel.abort();
      return closed;
    });

    const swept = await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 10,
      maxBatches: 10,
      signal: cancel.signal,
      deadline: FAR,
      ownerReadMs: READ_MS,
    });

    expect(swept).toEqual({ deleted: 0, owed: 0 });
    expect(ownerPort.status).toHaveBeenCalledTimes(1);
    expect(store.deleteAgedDeliveries).not.toHaveBeenCalled();
  });

  it("asks no owner once the signal aborts during the page read", async () => {
    const { deps, store, ownerPort } = setup([], { a: closed });
    const cancel = new AbortController();
    store.listAgedDeliveries.mockImplementationOnce(async () => {
      cancel.abort();
      return [row(1, "a")];
    });

    const swept = await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 10,
      maxBatches: 10,
      signal: cancel.signal,
      deadline: FAR,
      ownerReadMs: READ_MS,
    });

    expect(swept).toEqual({ deleted: 0, owed: 0 });
    expect(ownerPort.status).not.toHaveBeenCalled();
    expect(store.deleteAgedDeliveries).not.toHaveBeenCalled();
  });

  it("once its time budget is spent mid-page, deletes the rows already resolved and ends the run", async () => {
    const { deps, store, ownerPort } = setup([row(1, "a"), row(2, "b"), row(3, "c"), row(4, "d")], {
      a: closed,
      b: { kind: "unknown" },
      c: closed,
      d: closed,
    });
    // Each owner read takes two minutes; the budget runs out after the second.
    ownerPort.status.mockImplementation(async () => {
      clock.now = new Date(clock.now.getTime() + 2 * 60_000);
      return closed;
    });

    const swept = await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 4,
      maxBatches: 10,
      signal: LIVE,
      deadline: new Date(CUTOFF.getTime() + 3 * 60_000),
      ownerReadMs: READ_MS,
    });

    expect(swept.deleted).toBe(2);
    expect(ownerPort.status).toHaveBeenCalledTimes(2);
    expect(store.deleteAgedDeliveries.mock.calls.map(([, args]) => args.deliveryIds)).toEqual([
      ["delivery-1", "delivery-2"],
    ]);
    expect(store.listAgedDeliveries).toHaveBeenCalledTimes(1);
  });

  it("leaves the row of an owner read that never settles, deletes what was resolved, and ends the run", {
    timeout: 2_000,
  }, async () => {
    const { deps, store, ownerPort } = setup([row(1, "a"), row(2, "stuck"), row(3, "c")], {
      a: closed,
      c: closed,
    });
    const deadlines: Array<Date | undefined> = [];
    ownerPort.status.mockImplementation((id, deadline) => {
      deadlines.push(deadline);
      return id === "stuck" ? new Promise<never>(() => {}) : Promise.resolve(closed);
    });

    const swept = await sweepAgedDeliveries(deps, {
      createdBefore: CUTOFF,
      batchSize: 3,
      maxBatches: 10,
      signal: LIVE,
      deadline: FAR,
      ownerReadMs: READ_MS,
    });

    expect(swept.deleted).toBe(1);
    expect(store.deleteAgedDeliveries.mock.calls.map(([, args]) => args.deliveryIds)).toEqual([
      ["delivery-1"],
    ]);
    expect(ownerPort.status).toHaveBeenCalledTimes(2);
    expect(store.listAgedDeliveries).toHaveBeenCalledTimes(1);
    // Each call carries its own deadline, just past the sweep's wait.
    expect(deadlines).toEqual([
      new Date(CUTOFF.getTime() + READ_MS + 5_000),
      new Date(CUTOFF.getTime() + READ_MS + 5_000),
    ]);
  });

  it("deletes nothing once the signal aborts while the delete's transaction waits", async () => {
    const { deps, store } = setup([row(1, "a")], { a: closed });
    const cancel = new AbortController();
    let transactions = 0;
    const runInTx: Transactor = (cb) => {
      transactions += 1;
      if (transactions === 2) cancel.abort();
      return cb(FAKE_TX);
    };

    const swept = await sweepAgedDeliveries(
      { ...deps, runInTx },
      {
        createdBefore: CUTOFF,
        batchSize: 10,
        maxBatches: 10,
        signal: cancel.signal,
        deadline: FAR,
        ownerReadMs: READ_MS,
      },
    );

    expect(swept).toEqual({ deleted: 0, owed: 0 });
    expect(store.deleteAgedDeliveries).not.toHaveBeenCalled();
  });
});
