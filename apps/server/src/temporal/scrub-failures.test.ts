import type { Context } from "@temporalio/activity";
import {
  ApplicationFailure,
  ApplicationFailureCategory,
  CancelledFailure,
  CompleteAsyncError,
} from "@temporalio/common";
import type { ActivityExecuteInput } from "@temporalio/worker";
import { afterEach, describe, expect, it, vi } from "vitest";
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

const IDS = {
  workflowId: "wf-1",
  runId: "run-1",
  activityId: "7",
  activityType: "observeMemoryTurn",
  attempt: 2,
};

afterEach(() => {
  vi.restoreAllMocks();
});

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
    expect(logged).toHaveBeenCalledWith({ err: error, ...IDS }, "activity failed");
  });

  it("keeps a typed failure's type, retry flags, delay, category and details, drops its message and cause, and logs it", async () => {
    const typed = ApplicationFailure.create({
      type: "config",
      message: `config: ${MARKER}`,
      nonRetryable: true,
      details: [{ kind: "config" }],
      nextRetryDelay: "5s",
      category: ApplicationFailureCategory.BENIGN,
      cause: new Error(MARKER),
    });
    const warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    const thrown = await thrownBy(typed, live);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      type: "config",
      message: "config",
      nonRetryable: true,
      details: [{ kind: "config" }],
      nextRetryDelay: "5s",
      category: ApplicationFailureCategory.BENIGN,
      cause: undefined,
      stack: "",
    });
    expect(warned).toHaveBeenCalledWith({ err: typed, ...IDS }, "activity failed");
  });

  it("fails a cancellation thrown after the abort as a cancellation, without its message, and logs it", async () => {
    const cancel = new AbortController();
    cancel.abort();
    const warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    for (const error of [
      new DOMException("The operation was aborted.", "AbortError"),
      new CancelledFailure(MARKER),
      cancel.signal.reason,
    ]) {
      const thrown = await thrownBy(error, cancel.signal);

      expect(thrown).toBeInstanceOf(CancelledFailure);
      expect(String(thrown)).not.toContain(MARKER);
      expect(warned).toHaveBeenCalledWith({ err: error, ...IDS }, "activity cancelled");
    }
  });

  it("fails an error that races the abort as the failure it is, logged at error", async () => {
    const cancel = new AbortController();
    cancel.abort();
    const error = new Error(`update failed: params: ${MARKER}`);
    const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    const thrown = await thrownBy(error, cancel.signal);

    expect(thrown).toBeInstanceOf(ApplicationFailure);
    expect(thrown).toMatchObject({
      type: "Error",
      message: "activity failed; the worker logged its error",
      nonRetryable: false,
    });
    expect(logged).toHaveBeenCalledWith({ err: error, ...IDS }, "activity failed");
  });

  it("passes an async completion unchanged", async () => {
    const error = new CompleteAsyncError();

    expect(await thrownBy(error, live)).toBe(error);
  });
});
