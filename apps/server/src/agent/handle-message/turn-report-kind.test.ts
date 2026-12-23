import { describe, expect, it } from "vitest";
import { FAILURE_REASONS } from "../../temporal/flow/types.js";
import { TurnFailKindSchema } from "./turn-activities.js";
import {
  exitOwesNotice,
  owesFailureNotice,
  reportFailKind,
  reportOwesNotice,
} from "./turn-report-kind.js";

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
        "operator",
      ].sort(),
    );
    expect(owesFailureNotice("abandoned")).toBe(false);
    expect(owesFailureNotice("rows_deleted")).toBe(false);
  });
});

describe("exitOwesNotice", () => {
  it("notifies for a kind that owes it, cancelled included, unless another writer settled the turn", () => {
    for (const kind of TurnFailKindSchema.options) {
      for (const verdict of ["armed", "failed", "no_turn"] as const) {
        expect(exitOwesNotice(verdict, kind)).toBe(owesFailureNotice(kind));
      }
      expect(exitOwesNotice("settled", kind)).toBe(false);
      expect(exitOwesNotice("superseded", kind)).toBe(false);
    }
    expect(exitOwesNotice("failed", "cancelled")).toBe(true);
  });
});

describe("reportOwesNotice", () => {
  it.each([
    ["armed", "failed", "internal", true],
    ["failed", "failed", "internal", true],
    ["failed", "failed", "abandoned", false],
    ["failed", "terminated", "terminated", true],
    ["failed", "cancelled", "cancelled", false],
    ["no_turn", "failed", "internal", true],
    ["no_turn", "timed_out", "internal", true],
    ["no_turn", "lane_error", "internal", true],
    ["no_turn", "cancelled", "cancelled", false],
    ["no_turn", "terminated", "terminated", false],
    ["settled", "failed", "internal", false],
    ["settled", "terminated", "terminated", false],
    ["superseded", "failed", "internal", false],
  ] as const)(
    "a %s verdict of a %s job (%s) owes the notice: %s",
    (verdict, reason, kind, owes) => {
      expect(reportOwesNotice(verdict, reason, kind)).toBe(owes);
    },
  );
});
