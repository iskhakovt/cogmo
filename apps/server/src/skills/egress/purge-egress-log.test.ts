import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import type { SkillEgressStore } from "../store/egress.js";
import { purgeEgressLog } from "./purge-egress-log.js";

const live = () => new AbortController().signal;

describe("purgeEgressLog", () => {
  it("deletes a backlog batch by batch, each in a transaction of its own", async () => {
    const store = mock<SkillEgressStore>();
    store.deleteExpiredEgress
      .mockResolvedValueOnce(1_000)
      .mockResolvedValueOnce(1_000)
      .mockResolvedValueOnce(7);
    let transactions = 0;

    const result = await purgeEgressLog(
      {
        runInTx: (cb) => {
          transactions += 1;
          return fakeRunInTx(cb);
        },
        store,
      },
      live(),
    );

    expect(result).toEqual({ deleted: 2_007 });
    expect(transactions).toBe(3);
    expect(store.deleteExpiredEgress).toHaveBeenCalledWith(expect.anything(), {
      olderThanDays: 30,
      limit: 1_000,
    });
  });

  it("stops between batches once aborted", async () => {
    const store = mock<SkillEgressStore>();
    const abort = new AbortController();
    store.deleteExpiredEgress.mockImplementation(async () => {
      abort.abort(new Error("cancelled"));
      return 1_000;
    });

    await expect(purgeEgressLog({ runInTx: fakeRunInTx, store }, abort.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(store.deleteExpiredEgress).toHaveBeenCalledTimes(1);
  });
});
