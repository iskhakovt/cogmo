import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { TaskVolumes, VolumeRecord } from "./types.js";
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

describe("recordVolume", () => {
  it("answers once the insert settles, and settles with it", async () => {
    const volumes = mock<TaskVolumes>();
    volumes.record.mockReturnValue(okAsync(undefined));

    const recording = volumeWrites(volumes, SCOPE).recordVolume(
      VOLUME,
      ANSWERED,
      new AbortController().signal,
    );

    expect((await recording.answer).isOk()).toBe(true);
    await recording.settled;
    expect(volumes.record).toHaveBeenCalledWith(VOLUME, ANSWERED);
  });

  it.each([
    ["foreign", "denied"],
    ["other_instance", "unavailable"],
    ["record_failed", "record_failed"],
  ] as const)("answers a %s record as %s", async (kind, rejection) => {
    const volumes = mock<TaskVolumes>();
    volumes.record.mockReturnValue(errAsync({ kind }));

    const recording = volumeWrites(volumes, SCOPE).recordVolume(
      VOLUME,
      ANSWERED,
      new AbortController().signal,
    );

    expect((await recording.answer)._unsafeUnwrapErr().kind).toBe(rejection);
  });

  it("answers a create cut off before its insert daemon_failed, recording nothing", async () => {
    const volumes = mock<TaskVolumes>();

    const recording = volumeWrites(volumes, SCOPE).recordVolume(
      VOLUME,
      ANSWERED,
      AbortSignal.abort(),
    );

    expect((await recording.answer)._unsafeUnwrapErr().kind).toBe("daemon_failed");
    await recording.settled;
    expect(volumes.record).not.toHaveBeenCalled();
  });

  it("answers daemon_failed at the cut-off while the insert hangs, and settles once it does", async () => {
    const volumes = mock<TaskVolumes>();
    const written = Promise.withResolvers<void>();
    volumes.record.mockReturnValue(ResultAsync.fromSafePromise(written.promise));
    const cutOff = new AbortController();

    const recording = volumeWrites(volumes, SCOPE).recordVolume(VOLUME, ANSWERED, cutOff.signal);
    expect(await hasSettled(recording.answer)).toBe(false);
    cutOff.abort(new Error("deadline"));

    expect((await recording.answer)._unsafeUnwrapErr().kind).toBe("daemon_failed");
    expect(await hasSettled(recording.settled)).toBe(false);
    written.resolve();
    await recording.settled;
  });

  it("rejects the answer with a store throw before the cut-off, as a bug", async () => {
    const volumes = mock<TaskVolumes>();
    const bug = new TypeError("a bug");
    volumes.record.mockReturnValue(new ResultAsync(Promise.reject(bug)));

    const recording = volumeWrites(volumes, SCOPE).recordVolume(
      VOLUME,
      ANSWERED,
      new AbortController().signal,
    );

    await expect(recording.answer).rejects.toBe(bug);
    await recording.settled;
  });

  it("logs a store throw after the cut-off, the answer already given", async () => {
    const volumes = mock<TaskVolumes>();
    const thrown = Promise.withResolvers<never>();
    volumes.record.mockReturnValue(new ResultAsync(thrown.promise));
    const cutOff = new AbortController();
    const recording = volumeWrites(volumes, SCOPE).recordVolume(VOLUME, ANSWERED, cutOff.signal);
    cutOff.abort(new Error("deadline"));
    expect((await recording.answer)._unsafeUnwrapErr().kind).toBe("daemon_failed");

    const bug = new TypeError("a bug");
    thrown.reject(bug);
    await recording.settled;

    await vi.waitFor(() =>
      expect(log.error).toHaveBeenCalledWith(
        expect.objectContaining({ err: bug, dockerId: "v" }),
        expect.stringContaining("after its cut-off"),
      ),
    );
  });
});
