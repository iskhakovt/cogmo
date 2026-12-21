import { describe, expect, it } from "vitest";
import { FAILURE_REASONS } from "../../temporal/flow/types.js";
import { TurnFailKindSchema } from "./turn-activities.js";
import { owesFailureNotice, reportFailKind } from "./turn-report-kind.js";

describe("reportFailKind", () => {
  it.each([
    ["cancelled", null, "cancelled"],
    ["terminated", null, "terminated"],
    ["cancelled", "auth", "cancelled"],
    ["terminated", "internal", "terminated"],
  ] as const)("fails a %s job with its reason, whatever the type (%s)", (reason, type, kind) => {
    expect(reportFailKind(reason, type)).toBe(kind);
  });

  it.each(["failed", "timed_out", "lane_error"] as const)(
    "fails a %s job with the failure's type when it is a Fail kind",
    (reason) => {
      for (const kind of TurnFailKindSchema.options) {
        expect(reportFailKind(reason, kind)).toBe(kind);
      }
    },
  );

  it.each([
    ["failed", null],
    ["failed", "Error"],
    ["failed", "rows_deleted"],
    ["failed", "AUTH"],
    ["timed_out", null],
    ["timed_out", "conversation_not_found"],
    ["lane_error", null],
    ["lane_error", ""],
  ] as const)("fails a %s job of type %j as internal", (reason, type) => {
    expect(reportFailKind(reason, type)).toBe("internal");
  });

  it("maps every reason", () => {
    for (const reason of FAILURE_REASONS) {
      expect(TurnFailKindSchema.safeParse(reportFailKind(reason, null)).success).toBe(true);
    }
  });
});

describe("owesFailureNotice", () => {
  it("owes the notice for every kind the kind table gives one, and none for abandoned or rows_deleted", () => {
    const owing = TurnFailKindSchema.options.filter(owesFailureNotice);
    expect(owing.sort()).toEqual(
      [
        "internal",
        "bad_request",
        "auth",
        "billing",
        "provider_unavailable",
        "timed_out",
        "cancelled",
        "terminated",
      ].sort(),
    );
    expect(owesFailureNotice("abandoned")).toBe(false);
    expect(owesFailureNotice("rows_deleted")).toBe(false);
  });
});
