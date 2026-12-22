import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../../test/factories.js";
import type { AttachmentStore } from "../../../transport/attachment-store.js";
import type { TurnRetentionStore } from "../../store/index.js";
import { sweepTurnObjects } from "./sweep-turn-objects.js";

const PATHS = [1, 2, 3, 4].map((lease) => `generated/turn-1/1/0/${lease}.png`);
const LIVE = new AbortController().signal;

/** A turn whose third attempt settled, over a bucket holding `PATHS`. */
function setup() {
  const bucket = new Set(PATHS);
  const attachments = mock<AttachmentStore>();
  attachments.list.mockImplementation(async (prefix) =>
    [...bucket].filter((path) => path.startsWith(prefix)),
  );
  attachments.delete.mockImplementation(async (path) => {
    bucket.delete(path);
  });
  const turnRetentionStore = mock<TurnRetentionStore>();
  turnRetentionStore.listSettledToolCalls.mockResolvedValue([
    { iteration: 1, position: 0, lease: 3, text: "done" },
  ]);
  return { bucket, attachments, deps: { runInTx: fakeRunInTx, turnRetentionStore, attachments } };
}

describe("sweepTurnObjects", () => {
  it("deletes the turn's stray objects under its own prefix, and nothing on a re-run", async () => {
    const { bucket, attachments, deps } = setup();
    bucket.add("generated/turn-10/1/0/1.png");

    expect(await sweepTurnObjects(deps, { turnId: "turn-1", signal: LIVE })).toEqual({
      done: true,
      deleted: 3,
    });
    expect([...bucket]).toEqual([PATHS[2], "generated/turn-10/1/0/1.png"]);
    expect(attachments.list).toHaveBeenCalledWith("generated/turn-1/", { signal: LIVE });

    expect(await sweepTurnObjects(deps, { turnId: "turn-1", signal: LIVE })).toEqual({
      done: true,
      deleted: 0,
    });
  });

  it("deletes nothing when the listing fails", async () => {
    const { attachments, deps } = setup();
    attachments.list.mockRejectedValue(new Error("socket hang up"));

    expect(await sweepTurnObjects(deps, { turnId: "turn-1", signal: LIVE })).toEqual({
      done: false,
      deleted: 0,
    });
    expect(attachments.delete).not.toHaveBeenCalled();
  });

  it("goes on past a failed delete, is not done, and finishes on the next run", async () => {
    const { bucket, attachments, deps } = setup();
    attachments.delete.mockRejectedValueOnce(new Error("SlowDown"));

    expect(await sweepTurnObjects(deps, { turnId: "turn-1", signal: LIVE })).toEqual({
      done: false,
      deleted: 2,
    });
    expect([...bucket]).toEqual([PATHS[0], PATHS[2]]);
    expect(await sweepTurnObjects(deps, { turnId: "turn-1", signal: LIVE })).toEqual({
      done: true,
      deleted: 1,
    });
  });

  it("stops before its next delete once the signal aborts", async () => {
    const { attachments, deps } = setup();
    const cancel = new AbortController();
    attachments.delete.mockImplementationOnce(vi.fn(async () => cancel.abort()));

    expect(await sweepTurnObjects(deps, { turnId: "turn-1", signal: cancel.signal })).toEqual({
      done: false,
      deleted: 1,
    });
    expect(attachments.delete).toHaveBeenCalledTimes(1);
  });
});
