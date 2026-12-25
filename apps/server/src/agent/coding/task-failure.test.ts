import { describe, expect, it } from "vitest";
import { describeTaskFailure, maskTaskFailure, sessionFailure } from "./task-failure.js";
import type { TaskFailure } from "./types.js";

const PAT = `ghp_${"c3".repeat(18)}`;
const DETAIL = `fatal: unable to access 'ssh://git:${PAT}@github.com/o/r.git/'\nMY_TOKEN_${PAT}`;
const MASKED =
  "fatal: unable to access 'ssh://REDACTED@github.com/o/r.git/'\nMY_TOKEN_ghp_REDACTED";
const FAILURE: TaskFailure = { reason: "push_failed", detail: DETAIL };
const MASKED_FAILURE: TaskFailure = { reason: "push_failed", detail: MASKED };

const NOW = new Date("2026-12-25T20:00:00Z");
const HOUR_MS = 3_600_000;

describe("sessionFailure", () => {
  const exitOnly = { reason: "cli_exit_error", detail: "claude exit code 2" };

  it("gives the exit code alone when the CLI said nothing", () => {
    expect(sessionFailure({ exitCode: 2 }, NOW)).toEqual(exitOnly);
    expect(sessionFailure({ exitCode: 2, errorText: " \n" }, NOW)).toEqual(exitOnly);
  });

  it("adds the CLI's error text, cut to a bounded length", () => {
    expect(sessionFailure({ exitCode: 1, errorText: "no access to the model\n" }, NOW).detail).toBe(
      "claude exit code 1: no access to the model",
    );
    expect(sessionFailure({ exitCode: 1, errorText: "x".repeat(5_000) }, NOW).detail).toBe(
      `claude exit code 1: ${"x".repeat(500)}`,
    );
  });

  it("masks a secret the cut would split", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { detail } = sessionFailure(
      { exitCode: 1, errorText: `${"x ".repeat(245)}${secret}` },
      NOW,
    );
    expect(detail).not.toContain("ghp_a1B2");
  });

  const limited = (resetsAt: Date | null, errorText?: string) =>
    sessionFailure(
      { exitCode: 1, usageLimit: { resetsAt }, ...(errorText !== undefined && { errorText }) },
      NOW,
    );

  it("names a usage limit's reset, then the CLI's words", () => {
    const resetsAt = new Date("2026-12-30T20:05:27Z");
    expect(limited(resetsAt, "You've hit your weekly limit")).toEqual({
      reason: "usage_limited",
      detail: "resets at 2026-12-30 20:05 UTC. You've hit your weekly limit",
      usageResetsAt: resetsAt,
    });
    expect(limited(resetsAt).detail).toBe("resets at 2026-12-30 20:05 UTC");
  });

  it("takes a reset up to eight days ahead", () => {
    const usageResetsAt = new Date(NOW.getTime() + 8 * 24 * HOUR_MS);
    expect(limited(usageResetsAt)).toMatchObject({ usageResetsAt });
  });

  it.each([
    ["missing", null],
    ["now", NOW],
    ["past", new Date(NOW.getTime() - HOUR_MS)],
    ["more than eight days ahead", new Date(NOW.getTime() + 8 * 24 * HOUR_MS + 1)],
    ["no date", new Date(Number.NaN)],
  ])("keeps the reason and drops a reset that is %s", (_, resetsAt) => {
    expect(limited(resetsAt, "You've hit your 5-hour limit")).toEqual({
      reason: "usage_limited",
      detail: "You've hit your 5-hour limit",
    });
  });
});

describe("task failures", () => {
  it("maskTaskFailure masks the detail and keeps the rest", () => {
    expect(maskTaskFailure(FAILURE)).toEqual(MASKED_FAILURE);
    const limited: TaskFailure = { reason: "usage_limited", detail: "", usageResetsAt: NOW };
    expect(maskTaskFailure(limited)).toEqual(limited);
  });

  it("describeTaskFailure labels the reason and appends the detail when there is one", () => {
    expect(describeTaskFailure({ reason: "verify_failed", detail: "exit 1\n\nFAIL" })).toBe(
      "Verify failed: exit 1\n\nFAIL",
    );
    expect(describeTaskFailure({ reason: "user_cancelled", detail: "" })).toBe(
      "Cancelled by the user",
    );
  });
});
