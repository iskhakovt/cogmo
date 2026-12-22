import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { BootstrapLock } from "../../db/bootstrap-lock.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { Cutover, CutoverStore } from "../store/index.js";
import type { Handover } from "./handover.js";
import { type RearmStep, runCutover } from "./run-cutover.js";

const CUTOVER_AT = new Date("2026-12-08T12:00:00Z");

/** The bootstrap lock's contract: holders run one at a time, in arrival order. */
function serialLock(): BootstrapLock {
  const queue = { tail: Promise.resolve() };
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.tail.then(fn);
    queue.tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
}

/** A store holding one row, with the keyed insert's and the conditional UPDATE's semantics. */
function rowStore(stop: Date | null) {
  const state: { row: Cutover | null } = { row: null };
  const store = mock<CutoverStore>();
  store.insertOrReadCutover.mockImplementation(async () => {
    state.row ??= { id: "cutover-1", status: "rearming", createdAt: CUTOVER_AT };
    return { ...state.row };
  });
  store.findCutoverStop.mockResolvedValue(stop);
  store.shareCutoverStatus.mockImplementation(async (_tx, id) => {
    if (state.row?.id !== id) throw new Error("no cutover row");
    return state.row.status;
  });
  store.completeCutover.mockImplementation(async (_tx, id) => {
    const row = state.row;
    if (row === null || row.id !== id) throw new Error("no cutover row");
    if (row.status !== "rearming") return { kind: "stale", status: row.status };
    state.row = { ...row, status: "done" };
    return { kind: "transitioned" };
  });
  return { store, state };
}

/** What the steps of the store's cutover are handed. */
const handed = (stop: Date | null): Handover => ({
  id: "cutover-1",
  createdAt: CUTOVER_AT,
  reach: { kind: "before_stop", stop },
});

function step(name: string, count: number) {
  const rearm = vi.fn(async (_handover: Handover) => ok(count));
  return { name, rearm } satisfies RearmStep;
}

describe("runCutover", () => {
  it("inserts the row, runs each step with the stop and the row's time, and moves the row to done", async () => {
    const stop = new Date("2026-12-08T11:30:00Z");
    const { store, state } = rowStore(stop);
    const first = step("first", 2);
    const second = step("second", 0);

    const outcome = await runCutover(
      { bootstrapLock: serialLock(), runInTx: fakeRunInTx, store },
      { steps: () => [first, second] },
    );

    expect(outcome).toEqual(
      ok({
        kind: "rearmed",
        rearmed: [
          { step: "first", count: 2 },
          { step: "second", count: 0 },
        ],
      }),
    );
    expect(state.row?.status).toBe("done");
    expect(store.insertOrReadCutover).toHaveBeenCalledWith(
      expect.anything(),
      "inngest_to_temporal",
    );
    expect(store.findCutoverStop).toHaveBeenCalledWith(expect.anything(), CUTOVER_AT);
    expect(first.rearm).toHaveBeenCalledWith(handed(stop));
    expect(second.rearm).toHaveBeenCalledWith(handed(stop));
  });

  it("hands the steps no stop on a fresh database", async () => {
    const { store } = rowStore(null);
    const only = step("only", 0);

    await runCutover(
      { bootstrapLock: serialLock(), runInTx: fakeRunInTx, store },
      { steps: () => [only] },
    );

    expect(only.rearm).toHaveBeenCalledWith(handed(null));
  });

  it("re-arms nothing on a boot that reads done", async () => {
    const { store } = rowStore(null);
    const lock = serialLock();
    await runCutover({ bootstrapLock: lock, runInTx: fakeRunInTx, store }, { steps: () => [] });
    const again = step("again", 0);

    const outcome = await runCutover(
      { bootstrapLock: lock, runInTx: fakeRunInTx, store },
      { steps: () => [again] },
    );

    expect(outcome).toEqual(ok({ kind: "already_done" }));
    expect(again.rearm).not.toHaveBeenCalled();
    expect(store.completeCutover).toHaveBeenCalledTimes(1);
  });

  it("re-arms once across two concurrent boots: the second waits on the lock and reads done", async () => {
    const { store } = rowStore(null);
    const lock = serialLock();
    const shared = step("shared", 3);

    const outcomes = await Promise.all([
      runCutover({ bootstrapLock: lock, runInTx: fakeRunInTx, store }, { steps: () => [shared] }),
      runCutover({ bootstrapLock: lock, runInTx: fakeRunInTx, store }, { steps: () => [shared] }),
    ]);

    expect(shared.rearm).toHaveBeenCalledTimes(1);
    expect(outcomes).toEqual([
      ok({ kind: "rearmed", rearmed: [{ step: "shared", count: 3 }] }),
      ok({ kind: "already_done" }),
    ]);
  });

  it("leaves the row rearming when a step throws, and the next boot re-arms again", async () => {
    const { store, state } = rowStore(null);
    const lock = serialLock();
    const failing = {
      name: "flaky",
      rearm: vi.fn(async (_handover: Handover) => {
        throw new Error("temporal unreachable");
      }),
    } satisfies RearmStep;

    await expect(
      runCutover({ bootstrapLock: lock, runInTx: fakeRunInTx, store }, { steps: () => [failing] }),
    ).rejects.toThrow("temporal unreachable");
    expect(state.row?.status).toBe("rearming");

    const retry = step("flaky", 2);
    const outcome = await runCutover(
      { bootstrapLock: lock, runInTx: fakeRunInTx, store },
      { steps: () => [retry] },
    );

    expect(outcome).toEqual(ok({ kind: "rearmed", rearmed: [{ step: "flaky", count: 2 }] }));
    expect(state.row?.status).toBe("done");
  });

  it("returns a refused re-arm, runs no later step and leaves the row rearming", async () => {
    const { store, state } = rowStore(null);
    const error = { kind: "missing_id" as const, event: "response/ready" };
    const refused = {
      name: "refused",
      rearm: vi.fn(async (_handover: Handover) => err(error)),
    } satisfies RearmStep;
    const later = step("later", 0);

    const outcome = await runCutover(
      { bootstrapLock: serialLock(), runInTx: fakeRunInTx, store },
      { steps: () => [refused, later] },
    );

    expect(outcome).toEqual(err({ kind: "rearm_refused", step: "refused", error }));
    expect(later.rearm).not.toHaveBeenCalled();
    expect(state.row?.status).toBe("rearming");
  });

  it("returns completed_elsewhere when another boot moved the row during this one's re-arm", async () => {
    const { store, state } = rowStore(null);
    // Another boot, holding the lock this boot's dead session released, finishes first.
    const raced = {
      name: "raced",
      rearm: vi.fn(async (_handover: Handover) => {
        if (state.row !== null) state.row = { ...state.row, status: "done" };
        return ok(1);
      }),
    } satisfies RearmStep;

    const outcome = await runCutover(
      { bootstrapLock: serialLock(), runInTx: fakeRunInTx, store },
      { steps: () => [raced] },
    );

    expect(outcome).toEqual(err({ kind: "completed_elsewhere", status: "done" }));
  });

  it("stops at the first write after another boot finished, and runs no later step", async () => {
    const { store, state } = rowStore(null);
    const write = vi.fn(async () => 1);
    const later = step("later", 0);

    const outcome = await runCutover(
      { bootstrapLock: serialLock(), runInTx: fakeRunInTx, store },
      {
        steps: (fence) => [
          {
            name: "raced",
            rearm: async () => {
              if (state.row !== null) state.row = { ...state.row, status: "done" };
              return ok(await fence.runInTx(write));
            },
          },
          later,
        ],
      },
    );

    expect(outcome).toEqual(err({ kind: "completed_elsewhere", status: "done" }));
    expect(write).not.toHaveBeenCalled();
    expect(later.rearm).not.toHaveBeenCalled();
    expect(store.completeCutover).not.toHaveBeenCalled();
  });
});
