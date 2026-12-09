import type { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure, CompleteAsyncError } from "@temporalio/common";
import type { ActivityExecuteInput } from "@temporalio/worker";
import { describe, expect, it, vi } from "vitest";
import { logger } from "../logger.js";
import { expectDefined } from "../test/assertions.js";
import { scrubActivityFailures } from "./scrub-failures.js";

const MARKER = "Lives in Berlin";

function context(signal: AbortSignal): Context {
  return {
    info: {
      activityId: "7",
      activityType: "observeMemoryTurn",
      attempt: 2,
      workflowExecution: { workflowId: "wf-1", runId: "run-1" },
    },
    cancellationSignal: signal,
  } as unknown as Context;
}

async function thrownBy(error: unknown, signal: AbortSignal): Promise<unknown> {
  const execute = expectDefined(
    scrubActivityFailures(logger)(context(signal)).inbound?.execute,
    "execute",
  );
  const input = { args: [], headers: {} } as unknown as ActivityExecuteInput;
  return execute(input, () => Promise.reject(error)).catch((e: unknown) => e);
}

const live = new AbortController().signal;

describe("scrubActivityFailures", () => {
  it("fails an untyped throw with its class name and no message, stack or cause, and logs it with the ids", async () => {
    const error = new TypeError(`insert failed: params: "${MARKER}"`, { cause: new Error(MARKER) });
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const thrown = await thrownBy(error, live);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      type: "TypeError",
      message: "activity failed; the worker logged its error",
      nonRetryable: false,
      stack: "",
      cause: undefined,
    });
    expect(logged).toHaveBeenCalledWith(
      {
        err: error,
        workflowId: "wf-1",
        runId: "run-1",
        activityId: "7",
        activityType: "observeMemoryTurn",
        attempt: 2,
      },
      "activity failed",
    );
    logged.mockRestore();
  });

  it("keeps a typed failure's type, retry flag and details, and drops its message and cause", async () => {
    const typed = ApplicationFailure.create({
      type: "config",
      message: `config: ${MARKER}`,
      nonRetryable: true,
      details: [{ kind: "config" }],
      cause: new Error(MARKER),
    });

    const thrown = await thrownBy(typed, live);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      type: "config",
      message: "config",
      nonRetryable: true,
      details: [{ kind: "config" }],
      cause: undefined,
      stack: "",
    });
  });

  it("fails as a cancellation, without the thrown message, once the activity is cancelled", async () => {
    const cancel = new AbortController();
    cancel.abort();

    for (const error of [
      new DOMException("The operation was aborted.", "AbortError"),
      new Error(`update failed: params: ${MARKER}`),
      new CancelledFailure(MARKER),
    ]) {
      const thrown = await thrownBy(error, cancel.signal);

      expect(thrown).toBeInstanceOf(CancelledFailure);
      expect(String(thrown)).not.toContain(MARKER);
    }
  });

  it("passes an async completion unchanged", async () => {
    const error = new CompleteAsyncError();

    expect(await thrownBy(error, live)).toBe(error);
  });
});
