import { describe, expect, it } from "vitest";
import { cliExitFailure, describeTaskFailure, maskTaskFailure } from "./task-failure.js";
import type { TaskFailure } from "./types.js";

const PAT = `ghp_${"c3".repeat(18)}`;
const DETAIL = `fatal: unable to access 'ssh://git:${PAT}@github.com/o/r.git/'\nMY_TOKEN_${PAT}`;
const MASKED =
  "fatal: unable to access 'ssh://REDACTED@github.com/o/r.git/'\nMY_TOKEN_ghp_REDACTED";
const FAILURE: TaskFailure = { reason: "push_failed", detail: DETAIL };
const MASKED_FAILURE: TaskFailure = { reason: "push_failed", detail: MASKED };

describe("cliExitFailure", () => {
  const exitOnly = { reason: "cli_exit_error", detail: "claude exit code 2" };

  it("gives the exit code alone when the CLI said nothing", () => {
    expect(cliExitFailure({ exitCode: 2 })).toEqual(exitOnly);
    expect(cliExitFailure({ exitCode: 2, errorText: " \n" })).toEqual(exitOnly);
  });

  it("adds the CLI's error text, cut to a bounded length", () => {
    expect(cliExitFailure({ exitCode: 1, errorText: "no access to the model\n" }).detail).toBe(
      "claude exit code 1: no access to the model",
    );
    expect(cliExitFailure({ exitCode: 1, errorText: "x".repeat(5_000) }).detail).toBe(
      `claude exit code 1: ${"x".repeat(500)}`,
    );
  });

  it("masks a secret the cut would split", () => {
    const secret = `ghp_${"a1B2".repeat(9)}`;
    const { detail } = cliExitFailure({ exitCode: 1, errorText: `${"x ".repeat(245)}${secret}` });
    expect(detail).not.toContain("ghp_a1B2");
  });
});

describe("task failures", () => {
  it("maskTaskFailure masks the detail and keeps the reason", () => {
    expect(maskTaskFailure(FAILURE)).toEqual(MASKED_FAILURE);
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
