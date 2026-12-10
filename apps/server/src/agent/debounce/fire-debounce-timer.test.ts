import { afterEach, describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { debounceWaitMs } from "../../metrics.js";
import { fakeDurable } from "../../test/fake-durable.js";
import { fireDebounceTimer } from "./fire-debounce-timer.js";

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const noNewer = { runInTx, transportStore: { getNewestInboundId: async () => null } };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fireDebounceTimer", () => {
  it.each([
    ["idle" as const, ["newest-inbound"], "window"],
    ["maxwait" as const, [], "maxwait"],
  ])("sleeps, then emits inbound/ready, then records the %s wait", async (kind, reads, origin) => {
    const record = vi.spyOn(debounceWaitMs, "record");
    const step = fakeDurable();

    await fireDebounceTimer(step, noNewer, {
      kind,
      conversationId: "conv-1",
      inboundMessageId: "inbound-1",
      timeoutMs: 3000,
    });

    expect(step.planned()).toEqual([
      { kind: "sleep", id: "wait", duration: "3000ms" },
      ...reads.map((id) => ({ kind: "run", id })),
      {
        kind: "sendEvent",
        id: "fire",
        events: [
          expect.objectContaining({
            name: "inbound/ready",
            data: { conversationId: "conv-1", triggerInboundId: "inbound-1", origin },
          }),
        ],
      },
      { kind: "run", id: "record-wait" },
    ]);
    expect(record).toHaveBeenCalledExactlyOnceWith(3000, { kind });
  });

  it("sleeps and records the quantised wait, not the requested one", async () => {
    const record = vi.spyOn(debounceWaitMs, "record");
    const step = fakeDurable();

    await fireDebounceTimer(step, noNewer, {
      kind: "idle",
      conversationId: "conv-1",
      inboundMessageId: "inbound-1",
      timeoutMs: 2500,
    });

    expect(step.planned()[0]).toEqual({ kind: "sleep", id: "wait", duration: "2000ms" });
    expect(record).toHaveBeenCalledExactlyOnceWith(2000, { kind: "idle" });
  });
});
