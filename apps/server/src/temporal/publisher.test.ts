import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { DefinedEvent } from "./event-publisher.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import { createPublisher, isPublishRefused } from "./publisher.js";

const dispatcher = mock<Dispatcher>();
const publisher = createPublisher({ dispatcher });

const ready: DefinedEvent = {
  name: "inbound/ready",
  id: "ready:1",
  data: { conversationId: "c", triggerInboundId: null },
};
const idle: DefinedEvent = { name: "conversation/idle", data: { conversationId: "c" } };

beforeEach(() => {
  dispatcher.emit.mockReset();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  dispatcher.check.mockReset();
  dispatcher.check.mockResolvedValue(ok(undefined));
  dispatcher.concerns.mockImplementation((name) => name === "inbound/ready");
});

describe("createPublisher", () => {
  it("dispatches the events a function concerns, and no other of the batch", async () => {
    await expect(publisher.send([ready, idle])).resolves.toBeUndefined();
    expect(dispatcher.emit).toHaveBeenCalledExactlyOnceWith([ready]);
  });

  it("accepts an event no function concerns, checking and dispatching nothing", async () => {
    await publisher.send(idle);
    expect(dispatcher.check).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("refuses what the dispatcher's check rejects, dispatching nothing", async () => {
    const { id: _id, ...unkeyed } = ready;
    dispatcher.check.mockResolvedValue(err({ kind: "missing_id", event: "inbound/ready" }));
    const sent = publisher.send([idle, unkeyed]);
    await expect(sent).rejects.toSatisfy(isPublishRefused);
    await expect(sent).rejects.toThrow("missing_id");
    expect(dispatcher.check).toHaveBeenCalledWith([unkeyed]);
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("refuses on a dispatch contract error", async () => {
    dispatcher.emit.mockResolvedValue(
      err({ kind: "invalid_event", event: "inbound/ready", issues: "bad" }),
    );
    await expect(publisher.send(ready)).rejects.toSatisfy(isPublishRefused);
  });

  it("lets a transient dispatch failure through for the caller's retry", async () => {
    dispatcher.emit.mockRejectedValue(new Error("unavailable"));
    const sent = publisher.send(ready);
    await expect(sent).rejects.toThrow("unavailable");
    await expect(sent).rejects.not.toSatisfy(isPublishRefused);
  });
});
