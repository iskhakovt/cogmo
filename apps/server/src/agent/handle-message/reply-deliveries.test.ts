import { describe, expect, it } from "vitest";
import { CASE_MEDIA, REPLY_DELIVERY_CASES } from "../../test/reply-delivery-cases.js";
import { planReplyDeliveries, sentPositions } from "./reply-deliveries.js";

describe("planReplyDeliveries", () => {
  it.each(REPLY_DELIVERY_CASES)("records the shared case's text row: $name", (c) => {
    const rows = planReplyDeliveries(
      [{ sessionId: "s1", parts: ["text"], batch: c.batch }],
      { hasText: c.hasText, mediaCount: CASE_MEDIA.length },
      [{ sessionId: "s1", textCovered: c.textCovered, mediaSent: c.mediaSent }],
    );

    expect(rows).toEqual([
      c.expected.reason === null
        ? { sessionId: "s1", part: "text", status: c.expected.status }
        : { sessionId: "s1", part: "text", ...c.expected },
    ]);
  });

  it("owes a session the stream never reached its text and every medium", () => {
    expect(
      planReplyDeliveries(
        [{ sessionId: "s1", parts: ["text", "voice"], batch: false }],
        { hasText: true, mediaCount: 1 },
        [],
      ),
    ).toEqual([
      { sessionId: "s1", part: "text", status: "owed" },
      { sessionId: "s1", part: "voice", status: "owed" },
    ]);
  });
});

describe("sentPositions", () => {
  it("returns the positions of the reply's media a handle sent, ignoring paths the reply lacks", () => {
    expect(sentPositions(CASE_MEDIA, ["generated/second.png", "generated/other.png"])).toEqual([1]);
  });
});
