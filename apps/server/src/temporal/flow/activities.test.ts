import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { EventPublisher } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import { createFlowActivities } from "./activities.js";
import type { Dispatcher } from "./dispatcher.js";
import type { FlowEvent } from "./types.js";

const publisher = mock<EventPublisher>();
const dispatcher = mock<Dispatcher>();
const activities = createFlowActivities({ publisher, dispatcher, logger });

const idle = { name: "conversation/idle", id: "idle:1", data: { conversationId: "c" } } as const;
const ready: FlowEvent = {
  name: "inbound/ready",
  id: "ready:1",
  data: { conversationId: "c", triggerInboundId: null },
};

beforeEach(() => {
  publisher.send.mockReset();
  publisher.send.mockResolvedValue({ ids: [] });
  dispatcher.check.mockReset();
  dispatcher.check.mockResolvedValue(ok(undefined));
  dispatcher.emit.mockReset();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  dispatcher.startRun.mockReset();
  dispatcher.startRun.mockResolvedValue(ok(undefined));
});

describe("createFlowActivities", () => {
  it("publishes a workflow's emits through the shared publisher, so Inngest hears them too", async () => {
    await expect(activities.emit([idle])).resolves.toEqual({ ok: true, value: undefined });
    expect(publisher.send).toHaveBeenCalledWith([idle]);
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("refuses an emit's contract error as non-retryable, publishing nothing", async () => {
    dispatcher.check.mockResolvedValue(err({ kind: "missing_id", event: "conversation/idle" }));
    await expect(activities.emit([idle])).rejects.toMatchObject({
      type: "missing_id",
      nonRetryable: true,
    });
    expect(publisher.send).not.toHaveBeenCalled();
  });

  it("lets a transient publish failure through for the activity's retry", async () => {
    publisher.send.mockRejectedValue(new Error("unavailable"));
    await expect(activities.emit([idle])).rejects.toThrow("unavailable");
  });

  it("hands a run on through the dispatcher alone", async () => {
    await activities.startRun({ functionId: "turn", event: ready });
    expect(dispatcher.startRun).toHaveBeenCalledWith("turn", ready);
    expect(publisher.send).not.toHaveBeenCalled();
  });

  it("reports a failed job as flow/function.failed, keyed by the job", async () => {
    const report = {
      functionId: "turn",
      jobId: "turn:ready:1",
      event: ready,
      reason: "failed" as const,
      failure: null,
    };
    await activities.reportFailure(report);
    expect(dispatcher.emit).toHaveBeenCalledWith([
      { name: "flow/function.failed", id: "failed:turn:ready:1", data: report },
    ]);
  });
});
