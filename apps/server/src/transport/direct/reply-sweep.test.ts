import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import { mockAttachmentStore, mockTransportStore } from "../../test/factories.js";
import { createDirectReplySweepActivities, directReplySweepFunction } from "./reply-sweep.js";

vi.mock("../../temporal/heartbeat.js", () => ({
  heartbeating: <T>(work: (signal: AbortSignal) => Promise<T>) =>
    work(new AbortController().signal),
}));

const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

describe("direct-reply-sweep", () => {
  it("is a cron alone, daily", () => {
    expect(directReplySweepFunction).toMatchObject({
      id: "direct-reply-sweep",
      workflowType: "directReplySweepWorkflow",
      trigger: null,
      lane: null,
      cron: { schedule: "41 4 * * *", paused: false },
    });
  });

  it("sweeps the rows older than the retention, as of the activity's start", async () => {
    const transportStore = mockTransportStore();
    const before = Date.now();
    const { sweepDirectReplies } = createDirectReplySweepActivities({
      runInTx,
      transportStore,
      attachments: mockAttachmentStore(),
      retentionDays: 7,
    });

    expect(await sweepDirectReplies()).toEqual({ deleted: 0, voiceObjects: 0, failed: 0 });

    const [, { createdBefore }] = vi.mocked(transportStore.listExpiredDirectReplies).mock
      .calls[0] ?? [undefined, { createdBefore: new Date(0) }];
    const weekMs = 7 * 24 * 60 * 60 * 1000;
    expect(createdBefore.getTime()).toBeGreaterThanOrEqual(before - weekMs);
    expect(createdBefore.getTime()).toBeLessThanOrEqual(Date.now() - weekMs);
  });
});
