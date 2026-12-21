import { describe, expect, it, vi } from "vitest";
import {
  closedPastGrace,
  olderThanGrace,
  RECONCILE_GRACE_MS,
  scanByOwner,
} from "./owner-workflows.js";

const NOW = new Date("2026-12-21T12:00:00.000Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("closedPastGrace and olderThanGrace", () => {
  it("hold only strictly past 15 minutes", () => {
    expect(RECONCILE_GRACE_MS).toBe(15 * 60_000);
    expect(closedPastGrace(ago(RECONCILE_GRACE_MS + 1), NOW)).toBe(true);
    expect(closedPastGrace(ago(RECONCILE_GRACE_MS), NOW)).toBe(false);
    expect(closedPastGrace(ago(0), NOW)).toBe(false);
    expect(olderThanGrace(ago(RECONCILE_GRACE_MS + 1), NOW)).toBe(true);
    expect(olderThanGrace(ago(RECONCILE_GRACE_MS), NOW)).toBe(false);
  });
});

describe("scanByOwner", () => {
  /** A store read over ids "01".."NN", paged past the cursor. */
  function rows(count: number) {
    const all = Array.from({ length: count }, (_, i) => ({ id: String(i + 1).padStart(2, "0") }));
    return vi.fn(async ({ afterId, limit }: { afterId: string | null; limit: number }) =>
      all.filter((row) => afterId === null || row.id > afterId).slice(0, limit),
    );
  }

  it("stops at the limit, leaving later rows to the next run", async () => {
    const read = rows(10);
    const kept = await scanByOwner({ read, idOf: (row) => row.id, keep: async () => true }, 3);
    expect(kept.map((row) => row.id)).toEqual(["01", "02", "03"]);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("pages past rows it rejects until it has the limit", async () => {
    const read = rows(10);
    const kept = await scanByOwner(
      { read, idOf: (row) => row.id, keep: async (row) => Number(row.id) % 4 === 0 },
      2,
    );
    expect(kept.map((row) => row.id)).toEqual(["04", "08"]);
    expect(read.mock.calls.map(([page]) => page.afterId)).toEqual([null, "02", "04", "06"]);
  });

  it("ends at a short page, and on no rows", async () => {
    const read = rows(5);
    const kept = await scanByOwner({ read, idOf: (row) => row.id, keep: async () => false }, 2);
    expect(kept).toEqual([]);
    expect(read.mock.calls.map(([page]) => page.afterId)).toEqual([null, "02", "04"]);
    const none = rows(0);
    expect(
      await scanByOwner({ read: none, idOf: (row) => row.id, keep: async () => true }, 2),
    ).toEqual([]);
    expect(none).toHaveBeenCalledTimes(1);
  });
});
