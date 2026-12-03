import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { InMemoryVolumeNameLock } from "../volume-name-lock.js";
import { PendingDiscards } from "./pending-discards.js";
import type { TaskVolumeRow, TaskVolumes, VolumeRecord, VolumeRecordFailed } from "./types.js";
import type { VolumeDisposal } from "./volume-plan.js";
import { volumeWrites } from "./volume-writes.js";

const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../logger.js", () => ({ logger: { child: () => log } }));

const SCOPE = {
  taskId: "019d0000-0000-7000-8000-00000000aaaa",
  instanceId: "019d0000-0000-7000-8000-0000000000ff",
};
const VOLUME: VolumeRecord = {
  dockerId: "v",
  parentId: "019d0000-0000-7000-8000-000000000001",
  rootTaskId: SCOPE.taskId,
  depth: 1,
  labels: { "cogmo.managed": "true" },
  ttlExpiresAt: new Date("2026-12-01T00:00:00.000Z"),
  instanceId: SCOPE.instanceId,
};
const ANSWERED = { "cogmo.root_task": SCOPE.taskId, "cogmo.instance": SCOPE.instanceId };
const ROW: TaskVolumeRow = {
  id: "019d0000-0000-7000-8000-000000000002",
  dockerId: "v",
  rootTaskId: SCOPE.taskId,
  instanceId: SCOPE.instanceId,
};
const KEEP: VolumeDisposal = { kind: "keep" };
const DISCARD: VolumeDisposal = { kind: "discard" };

type Recorded = ResultAsync<TaskVolumeRow, VolumeRecordFailed>;

/** Volumes whose discard resolves, over a real name lock. */
function writes() {
  const volumes = mock<TaskVolumes>();
  volumes.discard.mockResolvedValue(undefined);
  const volumeLock = new InMemoryVolumeNameLock();
  const pendingDiscards = new PendingDiscards();
  return {
    volumes,
    volumeLock,
    pendingDiscards,
    ...volumeWrites({ volumes, volumeLock, pendingDiscards }, SCOPE),
  };
}

/** Whether `promise` has settled once pending callbacks have run. */
async function hasSettled(promise: Promise<unknown>): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await new Promise((resolve) => setImmediate(resolve));
  return settled;
}

/** Whether `name`'s lock is free now. */
async function isFree(volumeLock: InMemoryVolumeNameLock, name: string): Promise<boolean> {
  let ran = false;
  // A probe that waits runs once the holder releases, holding nothing up.
  void volumeLock.withName(name, { waitMs: null }, async () => {
    ran = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  return ran;
}

/** A record held until `written` resolves, then answering as `late` does. */
function held(late: () => Recorded): { record: Recorded; written: PromiseWithResolvers<void> } {
  const written = Promise.withResolvers<void>();
  return { record: new ResultAsync(written.promise.then(() => late())), written };
}

describe("recordVolume", () => {
  it("answers once the insert settles, and settles with it", async () => {
    const w = writes();
    w.volumes.record.mockReturnValue(okAsync(ROW));

    const recording = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, KEEP);

    expect((await recording.answer).isOk()).toBe(true);
    await recording.settled;
    expect(w.volumes.record).toHaveBeenCalledWith(VOLUME, ANSWERED);
  });

  it.each([
    ["foreign", "denied"],
    ["other_instance", "unavailable"],
    ["record_failed", "record_failed"],
  ] as const)("answers a %s record as %s", async (kind, rejection) => {
    const w = writes();
    w.volumes.record.mockReturnValue(errAsync({ kind }));

    const recording = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, KEEP);

    expect((await recording.answer)._unsafeUnwrapErr().kind).toBe(rejection);
    await recording.settled;
    expect(w.volumes.discard).not.toHaveBeenCalled();
  });

  it("answers a create cut off before its insert daemon_failed, recording nothing", async () => {
    const w = writes();

    const recording = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), KEEP);

    expect((await recording.answer)._unsafeUnwrapErr()).toEqual({
      kind: "daemon_failed",
      message: expect.stringContaining("cut off before its row was written"),
    });
    await recording.settled;
    expect(w.volumes.record).not.toHaveBeenCalled();
    expect(w.volumes.discard).not.toHaveBeenCalled();
  });

  it("answers daemon_failed at the cut-off while the insert hangs, and settles once it does", async () => {
    const w = writes();
    const { record, written } = held(() => okAsync(ROW));
    w.volumes.record.mockReturnValue(record);
    const cutOff = new AbortController();

    const recording = w.recordVolume(VOLUME, ANSWERED, cutOff.signal, KEEP);
    expect(await hasSettled(recording.answer)).toBe(false);
    cutOff.abort(new Error("deadline"));

    expect((await recording.answer)._unsafeUnwrapErr()).toEqual({
      kind: "daemon_failed",
      message: expect.stringContaining("cut off while its row was being written"),
    });
    expect(await hasSettled(recording.settled)).toBe(false);
    written.resolve();
    await recording.settled;
    expect(w.volumes.discard).not.toHaveBeenCalled();
  });

  it("rejects the answer with a store throw before the cut-off, as a bug", async () => {
    const w = writes();
    const bug = new TypeError("a bug");
    w.volumes.record.mockReturnValue(new ResultAsync(Promise.reject(bug)));

    const recording = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, KEEP);

    await expect(recording.answer).rejects.toBe(bug);
    await recording.settled;
    expect(w.volumes.discard).not.toHaveBeenCalled();
  });

  it("logs a store throw after the cut-off, the answer already given", async () => {
    const w = writes();
    const thrown = Promise.withResolvers<never>();
    w.volumes.record.mockReturnValue(new ResultAsync(thrown.promise));
    const cutOff = new AbortController();
    const recording = w.recordVolume(VOLUME, ANSWERED, cutOff.signal, KEEP);
    cutOff.abort(new Error("deadline"));
    expect((await recording.answer)._unsafeUnwrapErr().kind).toBe("daemon_failed");

    const bug = new TypeError("a bug");
    thrown.reject(bug);
    await recording.settled;

    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: bug, dockerId: "v" }),
      expect.stringContaining("after its cut-off"),
    );
  });

  describe("an unnamed create's volume", () => {
    it("is discarded under its name's lock when the create was cut off before its insert", async () => {
      const w = writes();
      let lockHeld = false;
      w.volumes.discard.mockImplementation(async (heldName) => {
        lockHeld = !(await isFree(w.volumeLock, heldName.name));
      });

      const recording = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), DISCARD);

      expect((await recording.answer)._unsafeUnwrapErr().kind).toBe("daemon_failed");
      await recording.settled;
      expect(w.volumes.discard).toHaveBeenCalledWith({ name: "v" }, VOLUME);
      expect(lockHeld).toBe(true);
      expect(w.volumes.record).not.toHaveBeenCalled();
      expect(await isFree(w.volumeLock, "v")).toBe(true);
    });

    it("is discarded only once its cut-off insert settles, and settled waits for the discard", async () => {
      const w = writes();
      const discarded = Promise.withResolvers<void>();
      w.volumes.discard.mockReturnValue(discarded.promise);
      const { record, written } = held(() => okAsync(ROW));
      w.volumes.record.mockReturnValue(record);
      const cutOff = new AbortController();
      const recording = w.recordVolume(VOLUME, ANSWERED, cutOff.signal, DISCARD);

      cutOff.abort(new Error("deadline"));
      expect((await recording.answer)._unsafeUnwrapErr().kind).toBe("daemon_failed");
      expect(await hasSettled(recording.settled)).toBe(false);
      expect(w.volumes.discard).not.toHaveBeenCalled();
      written.resolve();
      await vi.waitFor(() => expect(w.volumes.discard).toHaveBeenCalledWith({ name: "v" }, VOLUME));
      expect(await hasSettled(recording.settled)).toBe(false);
      discarded.resolve();
      await recording.settled;

      expect(await isFree(w.volumeLock, "v")).toBe(true);
    });

    it.each<[string, boolean, () => Recorded]>([
      ["a late row", true, () => okAsync(ROW)],
      [
        "a late record_failed, which may follow a committed row",
        true,
        () => errAsync({ kind: "record_failed" }),
      ],
      ["a late throw", true, () => new ResultAsync(Promise.reject(new TypeError("a bug")))],
      ["a late foreign record", false, () => errAsync({ kind: "foreign" })],
      ["a late other_instance record", false, () => errAsync({ kind: "other_instance" })],
    ])("after a cut-off and %s, discards the volume: %s", async (_l, discards, late) => {
      const w = writes();
      const { record, written } = held(late);
      w.volumes.record.mockReturnValue(record);
      const cutOff = new AbortController();
      const recording = w.recordVolume(VOLUME, ANSWERED, cutOff.signal, DISCARD);
      cutOff.abort(new Error("deadline"));
      await recording.answer;

      written.resolve();
      await recording.settled;

      expect(w.volumes.discard).toHaveBeenCalledTimes(discards ? 1 : 0);
    });

    it.each<[string, boolean, () => Recorded]>([
      ["a recorded row", false, () => okAsync(ROW)],
      ["record_failed", true, () => errAsync({ kind: "record_failed" })],
      ["a throw", true, () => new ResultAsync(Promise.reject(new TypeError("a bug")))],
      ["foreign", false, () => errAsync({ kind: "foreign" })],
      ["other_instance", false, () => errAsync({ kind: "other_instance" })],
    ])(
      "answered with %s before any cut-off, discards the volume: %s",
      async (_l, discards, record) => {
        const w = writes();
        w.volumes.record.mockReturnValue(record());

        const recording = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, DISCARD);
        await recording.answer.catch(() => undefined);
        await recording.settled;

        expect(w.volumes.discard).toHaveBeenCalledTimes(discards ? 1 : 0);
      },
    );

    it("is kept, logged, when its name stays busy for 5 seconds", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const w = writes();
        const release = Promise.withResolvers<void>();
        const holder = w.volumeLock.withName("v", { waitMs: 0 }, () => release.promise);
        await new Promise((resolve) => setImmediate(resolve));

        const recording = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), DISCARD);
        await vi.advanceTimersByTimeAsync(5_000);
        await recording.settled;

        expect(w.volumes.discard).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledWith(
          { dockerId: "v" },
          expect.stringContaining("stayed busy"),
        );
        release.resolve();
        await holder;
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a volume a named create returned while its discard was pending", async () => {
      const w = writes();
      const { record, written } = held(() => errAsync({ kind: "record_failed" }));
      w.volumes.record.mockReturnValueOnce(record).mockReturnValueOnce(okAsync(ROW));
      const cutOff = new AbortController();
      const unnamed = w.recordVolume(VOLUME, ANSWERED, cutOff.signal, DISCARD);
      cutOff.abort(new Error("deadline"));
      await unnamed.answer;

      const named = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, KEEP);
      expect((await named.answer).isOk()).toBe(true);
      await named.settled;
      written.resolve();
      await unnamed.settled;

      expect(w.volumes.discard).not.toHaveBeenCalled();
      expect(w.pendingDiscards.wasReturned("v")).toBe(false);
    });

    it("discards a volume a named create was refused, and one answered for no pending discard", async () => {
      const w = writes();
      w.volumes.record.mockReturnValueOnce(errAsync({ kind: "foreign" }));
      const named = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, KEEP);
      await named.answer;

      const unnamed = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), DISCARD);
      await unnamed.settled;

      expect(w.volumes.discard).toHaveBeenCalledTimes(1);
    });

    it("stops watching a volume its record answered with a row", async () => {
      const w = writes();
      w.volumes.record.mockReturnValue(okAsync(ROW));

      const unnamed = w.recordVolume(VOLUME, ANSWERED, new AbortController().signal, DISCARD);
      await unnamed.settled;

      w.pendingDiscards.returned("v");
      expect(w.pendingDiscards.wasReturned("v")).toBe(false);
    });

    it.each([
      ["removes it", () => Promise.resolve()],
      ["throws", () => Promise.reject(new TypeError("a bug"))],
    ])(
      "stays hidden while a discard that %s runs, and is released once it ends",
      async (_, ends) => {
        const w = writes();
        const discarding = Promise.withResolvers<void>();
        w.volumes.discard.mockReturnValue(discarding.promise.then(ends));

        const recording = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), DISCARD);
        await vi.waitFor(() => expect(w.volumes.discard).toHaveBeenCalledTimes(1));
        expect(w.discardPending("v")).toBe(true);
        discarding.resolve();
        await recording.settled;

        expect(w.discardPending("v")).toBe(false);
        w.pendingDiscards.returned("v");
        expect(w.pendingDiscards.wasReturned("v")).toBe(false);
      },
    );

    it("releases a volume kept because its name stayed busy", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const w = writes();
        const release = Promise.withResolvers<void>();
        const holder = w.volumeLock.withName("v", { waitMs: 0 }, () => release.promise);
        await new Promise((resolve) => setImmediate(resolve));

        const recording = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), DISCARD);
        await vi.advanceTimersByTimeAsync(4_999);
        expect(w.discardPending("v")).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        await recording.settled;

        expect(w.discardPending("v")).toBe(false);
        release.resolve();
        await holder;
      } finally {
        vi.useRealTimers();
      }
    });

    it("logs a discard that throws, settles, and releases its name", async () => {
      const w = writes();
      const bug = new TypeError("a bug");
      w.volumes.discard.mockRejectedValue(bug);

      const recording = w.recordVolume(VOLUME, ANSWERED, AbortSignal.abort(), DISCARD);

      await expect(recording.settled).resolves.toBeUndefined();
      expect(log.error).toHaveBeenCalledWith(
        { err: bug, dockerId: "v" },
        expect.stringContaining("discarding a volume threw"),
      );
      expect(await isFree(w.volumeLock, "v")).toBe(true);
    });
  });
});
