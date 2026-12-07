import { NonRetriableError } from "inngest";
import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { DefinedEvent, EventPublisher } from "../inngest/durable.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import { createDualPublisher, isPublishRefused } from "./publisher.js";

const inngest = mock<EventPublisher>();
const dispatcher = mock<Dispatcher>();
const publisher = createDualPublisher({ inngest, dispatcher });

const ready: DefinedEvent = {
  name: "inbound/ready",
  id: "ready:1",
  data: { conversationId: "c", triggerInboundId: null },
};
const idle: DefinedEvent = { name: "conversation/idle", data: { conversationId: "c" } };
const keyedIdle: DefinedEvent = { ...idle, id: "idle:1" };

beforeEach(() => {
  inngest.send.mockReset();
  inngest.send.mockResolvedValue({ ids: ["x"] });
  dispatcher.emit.mockReset();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  dispatcher.check.mockReset();
  dispatcher.check.mockResolvedValue(ok(undefined));
  dispatcher.concerns.mockImplementation((name) => name === "inbound/ready");
});

describe("createDualPublisher", () => {
  it("sends every event to Inngest as given, and the ones Temporal concerns to the dispatcher", async () => {
    await expect(publisher.send([ready, keyedIdle])).resolves.toEqual({ ids: ["x"] });
    expect(inngest.send).toHaveBeenCalledWith([ready, keyedIdle]);
    expect(dispatcher.emit).toHaveBeenCalledWith([ready]);
  });

  it("needs no id on an event no Temporal function concerns, and dispatches nothing for it", async () => {
    await publisher.send(idle);
    expect(inngest.send).toHaveBeenCalledWith(idle);
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("refuses an unkeyed event Temporal concerns as non-retryable, delivering nothing", async () => {
    const { id: _id, ...unkeyed } = ready;
    const sent = publisher.send([keyedIdle, unkeyed]);
    await expect(sent).rejects.toBeInstanceOf(NonRetriableError);
    await expect(sent).rejects.toSatisfy(isPublishRefused);
    await expect(sent).rejects.toThrow("an id on every event: inbound/ready");
    expect(inngest.send).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("requires an id on every event of a batch Temporal concerns any of, delivering nothing", async () => {
    const sent = publisher.send([ready, idle]);
    await expect(sent).rejects.toThrow("an id on every event: conversation/idle");
    expect(inngest.send).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("counts an empty id as none on every event of a routed batch", async () => {
    const sent = publisher.send([ready, { ...idle, id: "" }]);
    await expect(sent).rejects.toThrow("an id on every event: conversation/idle");
    expect(inngest.send).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("refuses data a routed event's schema rejects before either engine is called", async () => {
    dispatcher.check.mockResolvedValue(
      err({ kind: "invalid_event", event: "inbound/ready", issues: "bad" }),
    );
    await expect(publisher.send([ready, keyedIdle])).rejects.toSatisfy(isPublishRefused);
    expect(dispatcher.check).toHaveBeenCalledWith([ready]);
    expect(inngest.send).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("turns a dispatch contract error into a non-retryable error", async () => {
    dispatcher.emit.mockResolvedValue(
      err({ kind: "invalid_event", event: "inbound/ready", issues: "bad" }),
    );
    const sent = publisher.send(ready);
    await expect(sent).rejects.toBeInstanceOf(NonRetriableError);
    await expect(sent).rejects.toSatisfy(isPublishRefused);
  });

  it("lets a transient dispatch failure through for the caller's retry", async () => {
    dispatcher.emit.mockRejectedValue(new Error("unavailable"));
    const sent = publisher.send(ready);
    await expect(sent).rejects.toThrow("unavailable");
    await expect(sent).rejects.not.toSatisfy(isPublishRefused);
  });
});
