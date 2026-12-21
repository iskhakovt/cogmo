import { Writable } from "node:stream";
import type { Context } from "@temporalio/activity";
import { ActivityCancellationDetails, ApplicationFailure } from "@temporalio/common";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { expectDefined } from "../test/assertions.js";
import { type AttemptKeyExtractor, logActivityAttempts } from "./attempt-log.js";
import { heartbeating } from "./heartbeat.js";

const activity = vi.hoisted(() => ({ current: null as unknown }));

// `heartbeating` reads the attempt's context the way the worker gives it one.
vi.mock("@temporalio/activity", () => ({ Context: { current: () => activity.current } }));

/** Content no line may carry: a message, a name, an address. */
const PLANTED = "Remind Alice at alice@example.com about the lease";

interface AttemptOptions {
  next: () => Promise<unknown>;
  args?: unknown[];
  keys?: AttemptKeyExtractor;
  /** Aborts the attempt's signal with these details before the body settles. */
  cancel?: ActivityCancellationDetails | undefined;
}

interface Attempt {
  lines: Array<Record<string, unknown>>;
  /** Every byte the logger wrote. */
  raw: string;
  settled: Promise<unknown>;
}

function fakeContext(controller: AbortController, details: { current: unknown }): Context {
  const ctx = mock<Context>({
    info: mock<Context["info"]>({
      activityId: "7",
      activityType: "llmIteration",
      attempt: 2,
      workflowExecution: { workflowId: "handle-message:wake-1", runId: "run-1" },
    }),
    cancellationSignal: controller.signal,
    heartbeat: vi.fn(),
  });
  Object.defineProperty(ctx, "cancellationDetails", { get: () => details.current });
  return ctx;
}

function attempt(options: AttemptOptions): Attempt {
  const chunks: string[] = [];
  const logger = pino(
    { level: "info" },
    new Writable({
      write(chunk, _encoding, done) {
        chunks.push(String(chunk));
        done();
      },
    }),
  );
  const controller = new AbortController();
  const details = { current: undefined as unknown };
  const ctx = fakeContext(controller, details);
  activity.current = ctx;
  const execute = expectDefined(
    logActivityAttempts(logger, options.keys)(ctx).inbound?.execute,
    "execute",
  );
  const settled = execute({ args: options.args ?? [], headers: {} }, async () => {
    if ("cancel" in options) {
      details.current = options.cancel;
      controller.abort();
    }
    return options.next();
  });
  return {
    get lines() {
      return chunks.map((chunk) => LineSchema.parse(JSON.parse(chunk)));
    },
    get raw() {
      return chunks.join("");
    },
    settled,
  };
}

function endLine(run: Attempt): Record<string, unknown> {
  return expectDefined(
    run.lines.find((line) => line.msg === "activity attempt ended"),
    "end line",
  );
}

const LineSchema = z.record(z.string(), z.unknown());

const TurnArgsSchema = z.object({ turnId: z.string(), generation: z.number() });

const IDS = {
  activityType: "llmIteration",
  activityId: "7",
  attempt: 2,
  workflowId: "handle-message:wake-1",
  runId: "run-1",
};

describe("logActivityAttempts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("writes the start line with the attempt's ids before the body runs", async () => {
    let linesAtBody: Array<Record<string, unknown>> = [];
    const run = attempt({
      args: [{ text: PLANTED }],
      next: async () => {
        // The body starts inside `attempt()`, before `run` is assigned.
        await Promise.resolve();
        linesAtBody = run.lines;
        return undefined;
      },
    });
    await run.settled;
    expect(linesAtBody).toHaveLength(1);
    expect(linesAtBody[0]).toMatchObject({ ...IDS, msg: "activity attempt started" });
    expect(Object.keys(expectDefined(linesAtBody[0])).sort()).toEqual(
      [
        "activityId",
        "activityType",
        "attempt",
        "hostname",
        "level",
        "msg",
        "pid",
        "runId",
        "time",
        "workflowId",
      ].sort(),
    );
  });

  it("ends a returned attempt with its duration and the kind of its result, unwrapped", async () => {
    const results: Array<[unknown, string | undefined]> = [
      [{ ok: true, value: { kind: "admitted", turnId: "t-1" } }, "admitted"],
      [{ ok: false, error: { kind: "conversation_not_found" } }, "conversation_not_found"],
      [{ kind: "tools", calls: [{ position: 0 }] }, "tools"],
      [{ ok: true, value: { replyMessageId: "m-1" } }, undefined],
      ["skipped", undefined],
      [undefined, undefined],
    ];
    for (const [result, outcome] of results) {
      const run = attempt({
        next: () => new Promise((resolve) => setTimeout(() => resolve(result), 1_500)),
      });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(await run.settled).toBe(result);
      const end = endLine(run);
      expect(end).toMatchObject({ ...IDS, settled: "returned", durationMs: 1_500 });
      expect(end.outcome).toBe(outcome);
      expect(end).not.toHaveProperty("cancellation");
      expect(end).not.toHaveProperty("failureType");
      expect(end).not.toHaveProperty("beats");
    }
  });

  it("ends a failed attempt with the failure's type and retry flag, and rethrows it unchanged", async () => {
    const cases: Array<[unknown, Record<string, unknown>]> = [
      [
        ApplicationFailure.create({ type: "provider_unavailable", nonRetryable: false }),
        { failureType: "provider_unavailable", retryable: true },
      ],
      [
        ApplicationFailure.create({ type: "bad_request", nonRetryable: true }),
        { failureType: "bad_request", retryable: false },
      ],
      [new TypeError(PLANTED), { failureType: "other" }],
    ];
    for (const [error, fields] of cases) {
      const run = attempt({ next: () => Promise.reject(error) });
      await expect(run.settled).rejects.toBe(error);
      const end = endLine(run);
      expect(end).toMatchObject({ ...IDS, settled: "failed", ...fields });
      expect(end).not.toHaveProperty("outcome");
      if (!("retryable" in fields)) expect(end).not.toHaveProperty("retryable");
    }
  });

  it("records the worker's observed cancellation, the first flag in precedence order", async () => {
    const cases: Array<[ConstructorParameters<typeof ActivityCancellationDetails>[0], string]> = [
      [{ timedOut: true, cancelRequested: true, notFound: true }, "timed_out"],
      [{ workerShutdown: true, reset: true }, "worker_shutdown"],
      [{ reset: true, paused: true }, "reset"],
      [{ paused: true, cancelRequested: true }, "paused"],
      [{ cancelRequested: true, notFound: true }, "cancelled"],
      [{ notFound: true }, "not_found"],
      [{}, "unknown"],
    ];
    for (const [flags, cancellation] of cases) {
      const run = attempt({
        cancel: new ActivityCancellationDetails(flags),
        next: async () => ({ kind: "interrupted" }),
      });
      await run.settled;
      expect(endLine(run)).toMatchObject({
        settled: "returned",
        outcome: "interrupted",
        cancellation,
      });
    }
    const undetailed = attempt({
      cancel: undefined,
      next: () => Promise.reject(ApplicationFailure.create({ type: "cancelled" })),
    });
    await expect(undetailed.settled).rejects.toThrow();
    expect(endLine(undetailed)).toMatchObject({ settled: "failed", cancellation: "unknown" });
  });

  it("puts on both lines only the keys the extractor picks, from the activity's arguments", async () => {
    const keys = vi.fn<AttemptKeyExtractor>(({ attempt: n, args }) => {
      const { turnId, generation } = TurnArgsSchema.parse(args[0]);
      // A key outside the closed set never reaches a line.
      const answer = { turnId, generation, lease: 10 * generation + n, prompt: PLANTED };
      return answer;
    });
    const run = attempt({
      keys,
      args: [{ turnId: "t-1", generation: 1, iteration: 3, text: PLANTED }],
      next: async () => ({ kind: "continue" }),
    });
    await run.settled;
    expect(keys).toHaveBeenCalledWith({
      activityType: "llmIteration",
      attempt: 2,
      args: [{ turnId: "t-1", generation: 1, iteration: 3, text: PLANTED }],
    });
    for (const line of run.lines) {
      expect(line).toMatchObject({ turnId: "t-1", generation: 1, lease: 12 });
      expect(line).not.toHaveProperty("prompt");
      expect(line).not.toHaveProperty("iteration");
    }
  });

  it("ends a heartbeating attempt with its beats and its longest gap, the last beat to settlement included", async () => {
    const run = attempt({
      next: () =>
        heartbeating(
          () => new Promise((resolve) => setTimeout(() => resolve({ kind: "final" }), 12_000)),
          {
            intervalMs: 5_000,
          },
        ),
    });
    await vi.advanceTimersByTimeAsync(12_000);
    await run.settled;
    // Beats at 0 s, 5 s and 10 s; settlement 2 s after the last.
    expect(endLine(run)).toMatchObject({ outcome: "final", beats: 3, maxBeatGapMs: 5_000 });
  });

  it("writes no content planted in arguments, results, failure types or messages", async () => {
    const keys: AttemptKeyExtractor = () => ({ turnId: "t-1" });
    const runs = [
      attempt({
        keys,
        args: [PLANTED, { text: PLANTED }],
        next: async () => ({ kind: PLANTED, text: PLANTED }),
      }),
      attempt({ keys, next: async () => ({ ok: true, value: { kind: "final", reply: PLANTED } }) }),
      attempt({ keys, next: async () => ({ ok: false, error: { kind: "x", detail: PLANTED } }) }),
      attempt({
        keys,
        next: () =>
          Promise.reject(
            ApplicationFailure.create({ type: PLANTED, message: PLANTED, details: [PLANTED] }),
          ),
      }),
      attempt({ keys, next: () => Promise.reject(new Error(PLANTED)) }),
    ];
    for (const run of runs) await run.settled.catch(() => undefined);
    for (const run of runs) {
      expect(run.raw).not.toContain("Alice");
      expect(run.raw).not.toContain("alice@example.com");
      expect(run.lines).toHaveLength(2);
    }
    expect(endLine(expectDefined(runs[0])).outcome).toBe("other");
    expect(endLine(expectDefined(runs[3])).failureType).toBe("other");
  });
});
