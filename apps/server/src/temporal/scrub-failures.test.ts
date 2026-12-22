import type { Context, Info } from "@temporalio/activity";
import {
  ActivityCancellationDetails,
  type ActivityCancellationDetailsOptions,
  ApplicationFailure,
  ApplicationFailureCategory,
  CancelledFailure,
  CompleteAsyncError,
  noopMetricMeter,
} from "@temporalio/common";
import { loadDataConverter } from "@temporalio/common/internal/internal-non-workflow";
import { type ActivityExecuteInput, DefaultLogger } from "@temporalio/worker";
import { Activity, type CancelReason } from "@temporalio/worker/lib/activity";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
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

/** The logged fields as pino writes them: its `err` serializer keeps an error's message, stack and cause. */
function linesOf(calls: ReadonlyArray<ReadonlyArray<unknown>>): string {
  return JSON.stringify(
    calls.map(([fields]) => {
      const { err } = z.object({ err: z.unknown() }).parse(fields);
      return err instanceof Error ? pino.stdSerializers.err(err) : err;
    }),
  );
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
    expect(logged).toHaveBeenCalledWith(
      { err: expect.objectContaining({ name: "TypeError" }), ...IDS },
      "activity failed",
    );
    expect(linesOf(logged.mock.calls)).not.toContain(MARKER);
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
    expect(warned).toHaveBeenCalledWith(
      { err: expect.objectContaining({ name: "ApplicationFailure", type: "config" }), ...IDS },
      "activity failed",
    );
    expect(linesOf(warned.mock.calls)).not.toContain(MARKER);
  });

  it("passes a cancellation thrown after the abort on as its own class, without its text, and logs it", async () => {
    const cancel = new AbortController();
    cancel.abort();
    const warned = vi.spyOn(logger, "warn").mockImplementation(() => undefined);

    for (const [error, expected] of [
      [new CancelledFailure(MARKER), CancelledFailure],
      [new DOMException(`aborted: ${MARKER}`, "AbortError"), Error],
      [{ name: "AbortError", message: `aborted: ${MARKER}` }, Error],
    ] as const) {
      const thrown = await thrownBy(error, cancel.signal);

      expect(thrown).toBeInstanceOf(expected);
      expect(thrown).toHaveProperty("name", error.name);
      expect(String(thrown)).not.toContain(MARKER);
      expect(warned).toHaveBeenCalledWith(
        { err: expect.objectContaining({ name: error.name }), ...IDS },
        "activity cancelled",
      );
      expect(linesOf(warned.mock.calls)).not.toContain(MARKER);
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
    expect(logged).toHaveBeenCalledWith(
      { err: expect.objectContaining({ name: "Error" }), ...IDS },
      "activity failed",
    );
    expect(linesOf(logged.mock.calls)).not.toContain(MARKER);
  });

  it.each([
    // An own `constructor` is never read: the class comes from the prototype.
    ["constructor", "activity failed"],
    ["name", "activity failed with an error that can't be read"],
  ])(
    "fails a throw whose %s accessor throws generically, and logs it without text",
    async (accessor, line) => {
      const logged = vi.spyOn(logger, "error").mockImplementation(() => undefined);
      const hostile = Object.defineProperty(new Error("x"), accessor, {
        get: () => {
          throw new Error(`params: ${MARKER}`);
        },
      });

      const thrown = await thrownBy(hostile, AbortSignal.abort());

      expect(thrown).toBeInstanceOf(ApplicationFailure);
      expect(thrown).toMatchObject({ type: "Error", nonRetryable: false });
      expect(String(thrown)).not.toContain(MARKER);
      expect(logged).toHaveBeenLastCalledWith(expect.objectContaining(IDS), line);
      expect(linesOf(logged.mock.calls)).not.toContain(MARKER);
    },
  );

  it("passes an async completion unchanged", async () => {
    const error = new CompleteAsyncError();

    expect(await thrownBy(error, live)).toBe(error);
  });
});

/**
 * The worker's own verdict on an activity that throws once cancelled
 * (`Activity.run`), with the interceptor and without it: the interceptor
 * changes the text, never the verdict.
 */
describe("the worker's verdict through the interceptor", () => {
  const INFO = {
    activityId: "7",
    activityType: "observeMemoryTurn",
    attempt: 1,
    isLocal: false,
    taskQueue: "q",
    workflowNamespace: "n",
    workflowType: "w",
    workflowExecution: { workflowId: "wf-1", runId: "run-1" },
  } as unknown as Info;

  async function verdict(
    error: () => unknown,
    cancel: { reason: CancelReason; details: ActivityCancellationDetailsOptions } | null,
    scrub: boolean,
  ): Promise<unknown> {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    vi.spyOn(logger, "error").mockImplementation(() => undefined);
    let activity: Activity | undefined;
    activity = new Activity(
      INFO,
      async () => {
        if (cancel !== null) {
          expectDefined(activity, "activity").cancel(
            cancel.reason,
            new ActivityCancellationDetails(cancel.details),
          );
        }
        throw error();
      },
      loadDataConverter(),
      { type: "activity", namespace: "n", activityId: "7" } as never,
      undefined,
      () => undefined,
      undefined,
      new DefaultLogger("ERROR"),
      noopMetricMeter,
      scrub ? [scrubActivityFailures(logger)] : [],
    );
    const result = await activity.run({ args: [], headers: {} } as unknown as ActivityExecuteInput);
    return {
      kind: Object.keys(result).find((key) => key !== "toJSON"),
      type: result.failed?.failure?.applicationFailureInfo?.type ?? null,
      cancelled: result.cancelled?.failure?.canceledFailureInfo != null,
    };
  }

  const abortError = () => new DOMException(`aborted: ${MARKER}`, "AbortError");
  const structuralAbort = () => ({ name: "AbortError", message: `aborted: ${MARKER}` });
  const cancelled = () => new CancelledFailure(MARKER);
  const racing = () => new Error(`update failed: ${MARKER}`);

  it.each([
    ["a native AbortError on a cancel", abortError, "CANCELLED", { cancelRequested: true }],
    ["a native AbortError on a pause", abortError, "PAUSED", { paused: true }],
    ["a native AbortError on a reset", abortError, "RESET", { reset: true }],
    [
      "a structural AbortError on a cancel",
      structuralAbort,
      "CANCELLED",
      { cancelRequested: true },
    ],
    ["a CancelledFailure on a cancel", cancelled, "CANCELLED", { cancelRequested: true }],
    ["a CancelledFailure on a pause", cancelled, "PAUSED", { paused: true }],
    ["a CancelledFailure on a reset", cancelled, "RESET", { reset: true }],
    ["an error racing a cancel", racing, "CANCELLED", { cancelRequested: true }],
    ["an error racing a shutdown", racing, "WORKER_SHUTDOWN", { workerShutdown: true }],
  ] as const)("is the worker's own for %s", async (_label, error, reason, details) => {
    const cancel = { reason, details };

    expect(await verdict(error, cancel, true)).toEqual(await verdict(error, cancel, false));
  });

  it("reports a pause as the worker does: a CancelledFailure as ActivityPause, an abort as cancelled", async () => {
    const pause = { reason: "PAUSED", details: { paused: true } } as const;

    expect(await verdict(cancelled, pause, true)).toMatchObject({
      kind: "failed",
      type: "ActivityPause",
    });
    expect(await verdict(abortError, pause, true)).toMatchObject({
      kind: "cancelled",
      cancelled: true,
    });
  });
});
