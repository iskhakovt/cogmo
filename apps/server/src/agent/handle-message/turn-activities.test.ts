import { describe, expect, expectTypeOf, it } from "vitest";
import type { z } from "zod";
import { turnFailureKind } from "../store/schema.js";
import type { ProviderFailureKind } from "./provider-failure.js";
import {
  conversationDegradedEventId,
  TurnFailKindSchema,
  TurnProviderFailureSchema,
  turnFailedWriteKey,
  turnReportWriteKey,
} from "./turn-activities.js";

describe("the turn activities' kinds", () => {
  it("name exactly the provider failure kinds", () => {
    expectTypeOf<
      z.infer<typeof TurnProviderFailureSchema>["kind"]
    >().toEqualTypeOf<ProviderFailureKind>();
    expect(TurnProviderFailureSchema.parse({ kind: "auth" })).toEqual({ kind: "auth" });
    expect(TurnProviderFailureSchema.safeParse({ kind: "stale" }).success).toBe(false);
  });

  it("name every failure kind Fail writes, which is every stored kind but admission's", () => {
    expect([...TurnFailKindSchema.options, "rows_deleted"].sort()).toEqual(
      [...turnFailureKind.enumValues].sort(),
    );
    expect(TurnFailKindSchema.safeParse("rows_deleted").success).toBe(false);
    expect(TurnFailKindSchema.safeParse("Error").success).toBe(false);
  });

  it("key a turn's Fail, a report's Fail and a degraded reply by their durable ids", () => {
    expect(turnFailedWriteKey("handle-message:turn-wake-r")).toBe(
      "turn-failed:handle-message:turn-wake-r",
    );
    expect(turnReportWriteKey("handle-message:turn-wake-r")).toBe(
      "failed:handle-message:turn-wake-r",
    );
    expect(conversationDegradedEventId("t-1")).toBe("conversation-degraded-t-1");
  });
});
