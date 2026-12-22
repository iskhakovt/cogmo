import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../../db/index.js";
import { FAKE_TX } from "../../../test/factories.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import type { SweepableTurn, TurnRetentionStore } from "../../store/index.js";
import { sweepTerminalTurns } from "./sweep-terminal-turns.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const CUTOFFS = {
  createdBefore: new Date("2026-11-21T00:00:00.000Z"),
  toolRowsBefore: new Date("2026-12-21T11:00:00.000Z"),
};
const ARGS = {
  ...CUTOFFS,
  batchSize: 3,
  maxBatches: 10,
  signal: new AbortController().signal,
  objectsDeadline: new Date(NOW.getTime() + 60_000),
  turnObjectsMs: 15_000,
};
const NO_OBJECTS = { objects: 0, objectTurnsFailed: 0, objectTurnsWaiting: 0 };

/** Turns `t1`… in id order; those in `holders` called a tool that writes objects. */
function setup(count: number, holders: ReadonlyArray<string>) {
  const all: SweepableTurn[] = Array.from({ length: count }, (_, i) => ({
    turnId: `t${i + 1}`,
    mayHoldObjects: holders.includes(`t${i + 1}`),
  }));
  const present = new Set(all.map((t) => t.turnId));
  const store = mock<TurnRetentionStore>();
  store.listSweepableTurns.mockImplementation(async (_tx, { afterId, limit }) =>
    all.filter((t) => present.has(t.turnId) && t.turnId > (afterId ?? "")).slice(0, limit),
  );
  store.readSettledToolCalls.mockResolvedValue({ kind: "present", settled: [] });
  store.sweepTerminalTurns.mockImplementation(async (_tx, { turnIds }) => {
    for (const id of turnIds) present.delete(id);
    return { turns: turnIds.length, deliveries: turnIds.length };
  });
  const attachments = mock<AttachmentStore>();
  attachments.list.mockImplementation(async (prefix) => ok([`${prefix}1/0/1.png`]));
  attachments.delete.mockResolvedValue(undefined);
  const inTx = { open: 0 };
  const runInTx: Transactor = async (cb) => {
    inTx.open += 1;
    try {
      return await cb(FAKE_TX);
    } finally {
      inTx.open -= 1;
    }
  };
  const deps = { runInTx, turnRetentionStore: store, attachments, now: () => NOW, random: () => 0 };
  return { deps, store, attachments, inTx, present };
}

describe("sweepTerminalTurns", () => {
  it("sweeps pages past a cursor until one comes back short", async () => {
    const { deps, store } = setup(7, []);

    expect(await sweepTerminalTurns(deps, ARGS)).toEqual({
      turns: 7,
      deliveries: 7,
      ...NO_OBJECTS,
    });

    expect(store.listSweepableTurns.mock.calls.map(([, args]) => args)).toEqual(
      [null, "t3", "t6"].map((afterId) => ({ ...CUTOFFS, afterId, limit: 3 })),
    );
    expect(store.sweepTerminalTurns.mock.calls.map(([, args]) => args)).toEqual(
      [["t1", "t2", "t3"], ["t4", "t5", "t6"], ["t7"]].map((turnIds) => ({ ...CUTOFFS, turnIds })),
    );
  });

  it("stops at the batch bound, leaving the rest for the next run", async () => {
    const { deps, present } = setup(9, []);

    expect((await sweepTerminalTurns(deps, { ...ARGS, maxBatches: 2 })).turns).toBe(6);
    expect([...present]).toEqual(["t7", "t8", "t9"]);
  });

  it("stops between batches once the signal aborts", async () => {
    const { deps, store } = setup(9, []);
    const cancel = new AbortController();
    store.sweepTerminalTurns.mockImplementationOnce(async () => {
      cancel.abort();
      return { turns: 3, deliveries: 3 };
    });

    const swept = await sweepTerminalTurns(deps, { ...ARGS, signal: cancel.signal });

    expect(swept.turns).toBe(3);
    expect(store.listSweepableTurns).toHaveBeenCalledTimes(1);
  });

  it("deletes a turn's objects outside any transaction and before its rows", async () => {
    const { deps, store, attachments, inTx } = setup(2, ["t2"]);
    attachments.delete.mockImplementation(async () => {
      expect(inTx.open).toBe(0);
      expect(store.sweepTerminalTurns).not.toHaveBeenCalled();
    });

    expect(await sweepTerminalTurns(deps, ARGS)).toMatchObject({ turns: 2, objects: 1 });
    expect(attachments.list.mock.calls.map(([prefix]) => prefix)).toEqual(["generated/t2/"]);
    expect(attachments.delete).toHaveBeenCalledTimes(1);
  });

  it("keeps the rows of a turn whose listing or delete fails, and sweeps the turns after it", async () => {
    const { deps, attachments, present } = setup(5, ["t1", "t2", "t3", "t4"]);
    attachments.list.mockResolvedValueOnce(
      err({ kind: "request_failed", cause: new Error("socket hang up") }),
    );
    attachments.delete.mockRejectedValueOnce(new Error("AccessDenied"));

    expect(await sweepTerminalTurns(deps, ARGS)).toEqual({
      turns: 3,
      deliveries: 3,
      objects: 2,
      objectTurnsFailed: 2,
      objectTurnsWaiting: 0,
    });
    expect([...present]).toEqual(["t1", "t2"]);

    expect(await sweepTerminalTurns(deps, ARGS)).toMatchObject({ turns: 2, objectTurnsFailed: 0 });
    expect(present.size).toBe(0);
  });

  it("ends one turn's stuck listing at its bound and goes on", async () => {
    const { deps, attachments, present } = setup(2, ["t1", "t2"]);
    attachments.list.mockImplementationOnce(
      (_prefix, opts) =>
        new Promise((resolve) => {
          opts?.signal?.addEventListener("abort", () =>
            resolve(err({ kind: "request_failed", cause: new Error("aborted") })),
          );
        }),
    );

    expect(await sweepTerminalTurns(deps, { ...ARGS, turnObjectsMs: 20 })).toMatchObject({
      turns: 1,
      objectTurnsFailed: 1,
    });
    expect([...present]).toEqual(["t1"]);
  });

  it("past the object deadline sweeps only the turns that hold none", async () => {
    const { deps, attachments, present } = setup(5, ["t2", "t4"]);

    expect(await sweepTerminalTurns(deps, { ...ARGS, objectsDeadline: NOW })).toEqual({
      turns: 3,
      deliveries: 3,
      objects: 0,
      objectTurnsFailed: 0,
      objectTurnsWaiting: 2,
    });
    expect(attachments.list).not.toHaveBeenCalled();
    expect([...present]).toEqual(["t2", "t4"]);
  });

  it("gives healthy turns their share of the object time over runs that meet the same slow turns", async () => {
    const slow = ["t1", "t2", "t3", "t4"];
    const { deps, attachments, present } = setup(8, [
      "t1",
      "t2",
      "t3",
      "t4",
      "t5",
      "t6",
      "t7",
      "t8",
    ]);
    let clock = NOW.getTime();
    attachments.list.mockImplementation(async (prefix) => {
      if (!slow.some((id) => prefix === `generated/${id}/`)) return ok([]);
      clock += 15_000;
      return err({ kind: "request_failed", cause: new Error("timed out") });
    });
    // A fixed sequence, so every run of the test meets the same orders.
    let seed = 1;
    const random = () => {
      seed = (seed * 48_271) % 2_147_483_647;
      return seed / 2_147_483_647;
    };

    for (let run = 0; run < 5; run++) {
      const objectsDeadline = new Date(clock + 60_000);
      await sweepTerminalTurns(
        { ...deps, random, now: () => new Date(clock) },
        { ...ARGS, batchSize: 10, objectsDeadline },
      );
    }

    expect([...present]).toEqual(slow);
  });

  it("passes over a turn whose rows went after the page was read, neither swept nor failed", async () => {
    const { deps, store, attachments } = setup(2, ["t1"]);
    store.readSettledToolCalls.mockResolvedValue({ kind: "gone" });

    expect(await sweepTerminalTurns(deps, ARGS)).toEqual({
      turns: 1,
      deliveries: 1,
      ...NO_OBJECTS,
    });
    expect(attachments.list).not.toHaveBeenCalled();
    expect(store.sweepTerminalTurns.mock.calls[0]?.[1].turnIds).toEqual(["t2"]);
  });

  it("deletes no row once the signal aborts among a turn's objects", async () => {
    const { deps, store, attachments } = setup(2, ["t2"]);
    const cancel = new AbortController();
    attachments.delete.mockImplementationOnce(async () => cancel.abort());

    await sweepTerminalTurns(deps, { ...ARGS, signal: cancel.signal });

    expect(store.sweepTerminalTurns).not.toHaveBeenCalled();
  });
});
