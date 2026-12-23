import { describe, expect, it } from "vitest";
import { reminderCount, timeoutDecision } from "./gate-waiter.js";

describe("pipeline gate waiter", () => {
  it.each([
    [{ kind: "proceed" } as const, 0, "timeout_proceed"],
    [{ kind: "abort" } as const, 0, "timeout_abort"],
    [{ kind: "remind", maxReminders: 3, finalAction: "abort" } as const, 3, "timeout_abort"],
    [{ kind: "remind", maxReminders: 1, finalAction: "proceed" } as const, 1, "timeout_proceed"],
  ])("maps %o to %i reminders then %s", (onTimeout, reminders, decision) => {
    expect(reminderCount(onTimeout)).toBe(reminders);
    expect(timeoutDecision(onTimeout)).toBe(decision);
  });
});
