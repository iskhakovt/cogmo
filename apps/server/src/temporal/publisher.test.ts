import { NonRetriableError } from "inngest";
import { err, ok } from "neverthrow";
import { beforeEach, describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { DefinedEvent, EventPublisher } from "../inngest/durable.js";
import type { Dispatcher } from "./flow/dispatcher.js";
import { createDualPublisher } from "./publisher.js";

const inngest = mock<EventPublisher>();
const dispatcher = mock<Dispatcher>();
const publisher = createDualPublisher({ inngest, dispatcher });

const ready: DefinedEvent = {
  name: "inbound/ready",
  id: "ready:1",
  data: { conversationId: "c", triggerInboundId: null },
};
const idle: DefinedEvent = { name: "conversation/idle", data: { conversationId: "c" } };

beforeEach(() => {
  inngest.send.mockReset();
  inngest.send.mockResolvedValue({ ids: ["x"] });
  dispatcher.emit.mockReset();
  dispatcher.emit.mockResolvedValue(ok(undefined));
  dispatcher.concerns.mockImplementation((name) => name === "inbound/ready");
});

describe("createDualPublisher", () => {
  it("sends every event to Inngest as given, and the ones Temporal concerns to the dispatcher", async () => {
    await expect(publisher.send([ready, idle])).resolves.toEqual({ ids: ["x"] });
    expect(inngest.send).toHaveBeenCalledWith([ready, idle]);
    expect(dispatcher.emit).toHaveBeenCalledWith([ready]);
  });

  it("needs no id on an event no Temporal function concerns, and dispatches nothing for it", async () => {
    await publisher.send(idle);
    expect(inngest.send).toHaveBeenCalledWith(idle);
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("refuses an unkeyed event Temporal concerns as non-retryable, delivering nothing", async () => {
    const { id: _id, ...unkeyed } = ready;
    const sent = publisher.send([idle, unkeyed]);
    await expect(sent).rejects.toBeInstanceOf(NonRetriableError);
    await expect(sent).rejects.toThrow("need an id: inbound/ready");
    expect(inngest.send).not.toHaveBeenCalled();
    expect(dispatcher.emit).not.toHaveBeenCalled();
  });

  it("turns a dispatch contract error into a non-retryable error", async () => {
    dispatcher.emit.mockResolvedValue(
      err({ kind: "invalid_event", event: "inbound/ready", issues: "bad" }),
    );
    await expect(publisher.send(ready)).rejects.toBeInstanceOf(NonRetriableError);
  });

  it("lets a transient dispatch failure through for the caller's retry", async () => {
    dispatcher.emit.mockRejectedValue(new Error("unavailable"));
    await expect(publisher.send(ready)).rejects.toThrow("unavailable");
  });
});
