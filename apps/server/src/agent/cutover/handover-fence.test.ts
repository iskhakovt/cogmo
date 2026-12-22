import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { buildCodingTaskStartEvent } from "../../temporal/events.js";
import type { Dispatcher } from "../../temporal/flow/dispatcher.js";
import { fakeRunInTx } from "../../test/factories.js";
import type { CutoverStore } from "../store/index.js";
import type { CutoverStatusValue } from "../store/schema.js";
import { behindHandoverFence, fencedDispatcher } from "./handover-fence.js";

function deps(...statuses: [CutoverStatusValue, ...CutoverStatusValue[]]) {
  const store = mock<Pick<CutoverStore, "shareCutoverStatus">>();
  for (const status of statuses) store.shareCutoverStatus.mockResolvedValueOnce(status);
  return { runInTx: fakeRunInTx, store };
}

describe("behindHandoverFence", () => {
  it("runs a transaction while the handover is rearming, its row read first", async () => {
    const fenced = deps("rearming");
    const write = vi.fn(async () => {
      expect(fenced.store.shareCutoverStatus).toHaveBeenCalledWith(expect.anything(), "h-1");
      return 7;
    });

    expect(await behindHandoverFence(fenced, "h-1", ({ runInTx }) => runInTx(write))).toEqual(
      ok(7),
    );
  });

  it("returns the status it moved to, and runs neither that transaction nor what follows", async () => {
    const write = vi.fn(async () => undefined);

    const ran = await behindHandoverFence(deps("rearming", "done"), "h-1", async (fence) => {
      await fence.check();
      await fence.runInTx(write);
      await fence.runInTx(write);
    });

    expect(ran).toEqual(err("done"));
    expect(write).not.toHaveBeenCalled();
  });

  it("throws a step's own error as it is", async () => {
    const failure = new Error("temporal unreachable");
    await expect(
      behindHandoverFence(deps("rearming"), "h-1", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
  });
});

describe("fencedDispatcher", () => {
  it.each(["emit", "startRun"] as const)(
    "sends no %s once the handover has moved",
    async (call) => {
      const dispatcher = mock<Pick<Dispatcher, "emit" | "startRun">>();
      dispatcher.emit.mockResolvedValue(ok(undefined));
      dispatcher.startRun.mockResolvedValue(ok(undefined));
      const event = buildCodingTaskStartEvent({ taskId: "t-1" });

      const ran = await behindHandoverFence(deps("rearming", "done"), "h-1", async (fence) => {
        const fenced = fencedDispatcher(fence, dispatcher);
        const send = () =>
          call === "emit" ? fenced.emit([event]) : fenced.startRun("coding-progress", event);
        await send();
        await send();
      });

      expect(ran).toEqual(err("done"));
      expect(dispatcher[call]).toHaveBeenCalledTimes(1);
    },
  );
});
