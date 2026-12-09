import { ApplicationFailure } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import { describe, expect, it } from "vitest";
import { resultActivity } from "./activity.js";

type LookupError =
  | { kind: "stale"; at: number }
  | { kind: "unavailable" }
  | { kind: "bad_request"; field: string };

const activity = (result: Result<string, LookupError> | Error) =>
  resultActivity(
    async (): Promise<Result<string, LookupError>> => {
      if (result instanceof Error) throw result;
      return result;
    },
    { stale: "outcome", unavailable: "retryable", bad_request: "non_retryable" },
  );

describe("resultActivity", () => {
  it("returns a value as ok", async () => {
    await expect(activity(ok("v"))()).resolves.toEqual({ ok: true, value: "v" });
  });

  it("returns an outcome the workflow branches on as a value", async () => {
    await expect(activity(err({ kind: "stale", at: 3 }))()).resolves.toEqual({
      ok: false,
      error: { kind: "stale", at: 3 },
    });
  });

  it("throws a transient failure as a retryable ApplicationFailure typed by its kind", async () => {
    const failure = await activity(err({ kind: "unavailable" }))().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ApplicationFailure);
    expect(failure).toMatchObject({
      type: "unavailable",
      nonRetryable: false,
      details: [{ kind: "unavailable" }],
    });
  });

  it("throws a failure retrying can't fix as a non-retryable ApplicationFailure carrying the error", async () => {
    const failure = await activity(err({ kind: "bad_request", field: "x" }))().catch(
      (error: unknown) => error,
    );
    expect(failure).toMatchObject({
      type: "bad_request",
      nonRetryable: true,
      details: [{ kind: "bad_request", field: "x" }],
    });
  });

  it("lets a bug's throw through untyped", async () => {
    const bug = new TypeError("undefined is not a function");
    await expect(activity(bug)()).rejects.toBe(bug);
  });
});
