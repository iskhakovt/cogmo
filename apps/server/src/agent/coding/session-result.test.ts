import { describe, expect, it } from "vitest";
import { cliExitFailure, fromSessionResult } from "./session-result.js";

const failure = { reason: "cli_exit_error" as const, detail: "claude exit code 2" };

describe("cliExitFailure", () => {
  it("gives the exit code alone when the CLI said nothing", () => {
    expect(cliExitFailure({ exitCode: 2 })).toEqual(failure);
    expect(cliExitFailure({ exitCode: 2, errorText: " \n" })).toEqual(failure);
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

describe("fromSessionResult", () => {
  it("reads an errored memo as its failure", () => {
    expect(fromSessionResult({ kind: "errored", failure })).toEqual({ kind: "errored", failure });
  });

  it("reads a completed memo with its plan, dropping usage fields the backend did not report", () => {
    expect(
      fromSessionResult({
        kind: "completed",
        plan: "## Plan",
        usage: { inputTokens: 10, outputTokens: undefined },
      }),
    ).toEqual({ kind: "completed", plan: "## Plan", usage: { inputTokens: 10 } });
    expect(fromSessionResult({ kind: "completed" })).toEqual({ kind: "completed" });
  });

  describe("a memo from a run in flight across the deploy", () => {
    it("reads `{ isError, failure }` as its failure", () => {
      expect(fromSessionResult({ isError: true, failure })).toEqual({ kind: "errored", failure });
    });

    it("reads `{ isError, failureReason }` as a cli_exit_error with its text as the detail", () => {
      expect(fromSessionResult({ isError: true, failureReason: "claude exit code 2" })).toEqual({
        kind: "errored",
        failure,
      });
    });

    it("reads `{ isError: false }` as completed, with its plan and reported usage", () => {
      expect(
        fromSessionResult({
          isError: false,
          plan: "## Plan",
          usage: { inputTokens: 10, outputTokens: undefined },
        }),
      ).toEqual({ kind: "completed", plan: "## Plan", usage: { inputTokens: 10 } });
      expect(fromSessionResult({ isError: false })).toEqual({ kind: "completed" });
    });
  });

  it("refuses a shape no session wrote", () => {
    expect(() =>
      fromSessionResult({ kind: "errored", failure: { reason: "nope", detail: "" } }),
    ).toThrow();
    expect(() => fromSessionResult({ kind: "errored" })).toThrow();
    expect(() => fromSessionResult({ kind: "completed", isError: false })).toThrow();
    expect(() => fromSessionResult({ isError: true, exitCode: 2 })).toThrow();
    // Errored without saying why.
    expect(() => fromSessionResult({ isError: true })).toThrow();
  });
});
