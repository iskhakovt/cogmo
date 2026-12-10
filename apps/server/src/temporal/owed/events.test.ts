import { describe, expect, expectTypeOf, it } from "vitest";
import { buildInboundArrivedEvent, buildTurnSettledEvent } from "../../inngest/events.js";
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
});
