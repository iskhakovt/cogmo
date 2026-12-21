import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { mockAttachmentStore, mockTransportStore } from "../../test/factories.js";
import type { ExpiredDirectReply } from "../store/index.js";
import { type SweepDirectRepliesDeps, sweepDirectReplies } from "./sweep-direct-replies.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const NOW = new Date("2026-12-21T04:41:00.000Z");
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * A feed of expired rows behind fakes that record the order of the sweep's
 * calls; a deleted row leaves the listing, as in the table.
 */
function feed(rows: ExpiredDirectReply[]) {
  const order: string[] = [];
  const held = new Map(rows.map((row) => [row.id, row]));
  const transportStore = mockTransportStore({
    listExpiredDirectReplies: vi.fn(async (_tx, { limit }) => [...held.values()].slice(0, limit)),
    deleteDirectReply: vi.fn(async (_tx, id: string) => {
      order.push(`row:${id}`);
      return held.delete(id);
    }),
  });
  const attachments = mockAttachmentStore({
    delete: vi.fn(async (key: string) => {
      order.push(`object:${key}`);
    }),
  });
  const deps: SweepDirectRepliesDeps = { runInTx: fakeRunInTx, transportStore, attachments };
  return { deps, order, held, transportStore, attachments };
}

function sweep(deps: SweepDirectRepliesDeps, signal = new AbortController().signal) {
  return sweepDirectReplies(deps, { now: NOW, retentionMs: WEEK_MS, signal });
}

const VOICE_ROW: ExpiredDirectReply = {
  id: "r-1",
  voice: { key: "direct-voice/m-1.ogg", mediaType: "audio/ogg" },
};
const REPLY_ROW: ExpiredDirectReply = { id: "r-2", voice: null };

describe("sweepDirectReplies", () => {
  it("lists rows created before now less the retention", async () => {
    const { deps, transportStore } = feed([]);

    await sweep(deps);

    expect(transportStore.listExpiredDirectReplies).toHaveBeenCalledWith(expect.anything(), {
      createdBefore: new Date(NOW.getTime() - WEEK_MS),
      limit: 100,
    });
  });

  it("deletes each row's voice object before the row, and leaves images to the transcript", async () => {
    const { deps, order } = feed([VOICE_ROW, REPLY_ROW]);

    expect(await sweep(deps)).toEqual({ deleted: 2, voiceObjects: 1 });
    expect(order).toEqual(["object:direct-voice/m-1.ogg", "row:r-1", "row:r-2"]);
  });

  it("keeps the row when its object's delete fails, and the next run finishes it", async () => {
    const { deps, held, attachments } = feed([VOICE_ROW]);
    vi.mocked(attachments.delete).mockRejectedValueOnce(new Error("bucket unreachable"));

    await expect(sweep(deps)).rejects.toThrow("bucket unreachable");
    expect([...held.keys()]).toEqual(["r-1"]);

    expect(await sweep(deps)).toEqual({ deleted: 1, voiceObjects: 1 });
    expect(held.size).toBe(0);
  });

  it("resumes after dying between the object's delete and the row's: the next run deletes the row", async () => {
    const { deps, held, order, transportStore } = feed([VOICE_ROW]);
    vi.mocked(transportStore.deleteDirectReply).mockRejectedValueOnce(new Error("connection lost"));

    await expect(sweep(deps)).rejects.toThrow("connection lost");
    expect([...held.keys()]).toEqual(["r-1"]);

    // S3 answers a missing key's delete with success, so the object counts as done.
    expect(await sweep(deps)).toEqual({ deleted: 1, voiceObjects: 1 });
    expect(order).toEqual([
      "object:direct-voice/m-1.ogg",
      "object:direct-voice/m-1.ogg",
      "row:r-1",
    ]);
  });

  it("counts no row an overlapping attempt deleted first", async () => {
    const { deps, transportStore } = feed([REPLY_ROW]);
    vi.mocked(transportStore.deleteDirectReply).mockResolvedValueOnce(false);
    vi.mocked(transportStore.listExpiredDirectReplies)
      .mockResolvedValueOnce([REPLY_ROW])
      .mockResolvedValueOnce([]);

    expect(await sweep(deps)).toEqual({ deleted: 0, voiceObjects: 0 });
  });

  it("lists again while a batch comes back full", async () => {
    const rows = Array.from({ length: 150 }, (_, i) => ({ id: `r-${i}`, voice: null }));
    const { deps, transportStore } = feed(rows);

    expect(await sweep(deps)).toEqual({ deleted: 150, voiceObjects: 0 });
    expect(transportStore.listExpiredDirectReplies).toHaveBeenCalledTimes(2);
  });

  it("stops between rows once its signal aborts", async () => {
    const abort = new AbortController();
    const { deps, held, transportStore } = feed([REPLY_ROW, { id: "r-3", voice: null }]);
    vi.mocked(transportStore.deleteDirectReply).mockImplementationOnce(async (_tx, id) => {
      abort.abort();
      return held.delete(id);
    });

    expect(await sweep(deps, abort.signal)).toEqual({ deleted: 1, voiceObjects: 0 });
    expect([...held.keys()]).toEqual(["r-3"]);
  });
});
