import { describe, expect, expectTypeOf, it } from "vitest";
import { COOLDOWN_LAPSE_CAPS } from "../../agent/cooldown.js";
import { gatePendingEvent } from "../../agent/pipeline/gate-functions.js";
import {
  buildInboundArrivedEvent,
  buildPipelineGateSettledEvent,
  buildTurnResumeRequestedEvent,
  buildTurnSettledEvent,
  buildTurnWakeEvent,
} from "../../inngest/events.js";
import { OWED_EVENT_TYPES, type OwedEvent, type OwedEventBody, OwedEventSchema } from "./events.js";

/** An owed event's name and data, variant by variant. */
type BodyOf<E> = E extends { name: infer N; data: infer D } ? { name: N; data: D } : never;

describe("OwedEventSchema", () => {
  it("parses exactly the owed events, by name and data", () => {
    expectTypeOf<OwedEventBody>().toEqualTypeOf<BodyOf<OwedEvent>>();
    expect(OwedEventSchema.options.map((option) => option.shape.name.value)).toEqual(
      OWED_EVENT_TYPES.map((type) => type.name),
    );
  });

  it("keeps a builder's name and data, and rejects data its event's schema rejects", () => {
    const { name, data } = buildInboundArrivedEvent({ conversationId: "c", inboundMessageId: "i" });

    expect(OwedEventSchema.parse({ name, data })).toEqual({ name, data });
    expect(OwedEventSchema.safeParse({ name, data: { conversationId: "c" } }).success).toBe(false);
    expect(OwedEventSchema.safeParse({ name: "response/ready", data }).success).toBe(false);
  });

  it("parses the settlement wake Complete records, and refuses one without its turn", () => {
    const { name, data } = buildTurnSettledEvent({ conversationId: "c", turnId: "t" });

    expect(OwedEventSchema.parse({ name, data })).toEqual({ name, data });
    const noTurn = { conversationId: "c", triggerInboundId: null, origin: "settlement" };
    expect(OwedEventSchema.safeParse({ name, data: noTurn }).success).toBe(false);
  });

  it("parses the turn wake routing records, and refuses one without its wake id", () => {
    const { name, data } = buildTurnWakeEvent({
      id: "ready-1",
      data: { conversationId: "c", triggerInboundId: "i" },
    });

    expect(OwedEventSchema.parse({ name, data })).toEqual({ name, data });
    const { wakeEventId: _, ...noWake } = data;
    expect(OwedEventSchema.safeParse({ name, data: noWake }).success).toBe(false);
  });

  it("parses the lapse wake's trigger an arming Fail records", () => {
    const body = {
      name: "conversation/cooldown/lapse-armed",
      data: {
        conversationId: "c",
        writeKey: "turn-failed:handle-message:turn-wake-ready-1",
        cooldownSeconds: 60,
        ...COOLDOWN_LAPSE_CAPS,
      },
    };

    expect(OwedEventSchema.parse(body)).toEqual(body);
    expect(
      OwedEventSchema.safeParse({ ...body, data: { ...body.data, writeKey: "" } }).success,
    ).toBe(false);
  });

  it("parses the resume request /repair records, and refuses one without its generation", () => {
    const { name, data } = buildTurnResumeRequestedEvent({
      conversationId: "c",
      turnId: "t",
      generation: 1,
    });

    expect(OwedEventSchema.parse({ name, data })).toEqual({ name, data });
    const { generation: _, ...noGeneration } = data;
    expect(OwedEventSchema.safeParse({ name, data: noGeneration }).success).toBe(false);
  });

  it("parses a gate waiter's start and its settlement, and refuses either without its waiter", () => {
    const pending = gatePendingEvent({
      runId: "r",
      conversationId: "c",
      stageIndex: 1,
      iteration: 0,
      waiter: 1,
      gate: { timeout: "1h", onTimeout: { kind: "proceed" } },
    });
    const settled = buildPipelineGateSettledEvent({ gateKey: "r:1:0", waiter: 1 });

    for (const { name, data } of [pending, settled]) {
      expect(OwedEventSchema.parse({ name, data })).toEqual({ name, data });
      const { waiter: _, ...noWaiter } = data;
      expect(OwedEventSchema.safeParse({ name, data: noWaiter }).success).toBe(false);
    }
  });
});
