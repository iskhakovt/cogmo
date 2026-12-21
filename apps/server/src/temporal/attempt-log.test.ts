import { Writable } from "node:stream";
import type { Context } from "@temporalio/activity";
import { ActivityCancellationDetails, ApplicationFailure } from "@temporalio/common";
import type { ActivityExecuteInput } from "@temporalio/worker";
import pino from "pino";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { expectDefined } from "../test/assertions.js";
import { type AttemptKeyExtractor, type AttemptKeys, logActivityAttempts } from "./attempt-log.js";
import { heartbeating } from "./heartbeat.js";

const activity = vi.hoisted(() => ({ current: null as unknown, beatRecordThrows: false }));

// `heartbeating` reads the attempt's context the way the worker gives it one.
vi.mock("@temporalio/activity", () => ({ Context: { current: () => activity.current } }));

vi.mock("./heartbeat.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./heartbeat.js")>();
  return {
    ...actual,
    beatRecordOf: (context: Context) => {
      if (activity.beatRecordThrows) throw new Error("record unreadable");
      return actual.beatRecordOf(context);
    },
  };
});

/** Content no line may carry: a message, a name, an address. */
const PLANTED = "Remind Alice at alice@example.com about the lease";

interface AttemptOptions {
  next: () => Promise<unknown>;
  args?: unknown[];
  keys?: AttemptKeyExtractor;
  /** Aborts the attempt's signal with these details before the body settles. */
  cancel?: ActivityCancellationDetails | undefined;
  /** The lines, by message, whose `logger.info` call throws. */
  throwOn?: ReadonlyArray<string>;
  /** The lines, by message, whose `logger.info` call returns a rejected promise. */
  rejectOn?: ReadonlyArray<string>;
  /** The calling workflow's id. */
  workflowId?: string;
  /** The `Context` properties whose read throws. */
  brokenReads?: ReadonlyArray<"info" | "cancellationSignal">;
  /** The interceptor's input, in place of one built from `args`. */
  input?: ActivityExecuteInput;
  /** How many reads of `Context.info` succeed before every later one throws. */
  infoReads?: number;
  /** The logger defines a throwing enumerable getter on every fields object it is handed. */
  poisonFields?: true;
}

interface Attempt {
  lines: Array<Record<string, unknown>>;
  /** Every byte the logger wrote. */
  raw: string;
  settled: Promise<unknown>;
  /** How many times the interceptor called the activity. */
  bodyRuns: () => number;
}

function fakeContext(
  controller: AbortController,
  details: { current: unknown },
  options: AttemptOptions,
): Context {
  const ctx = mock<Context>({
    info: mock<Context["info"]>({
      activityId: "7",
      activityType: "llmIteration",
      attempt: 2,
      workflowType: "handleMessage",
      workflowExecution: {
        workflowId: options.workflowId ?? "handle-message:wake-1",
        runId: RUN_ID,
      },
    }),
    cancellationSignal: controller.signal,
    heartbeat: vi.fn(),
  });
  Object.defineProperty(ctx, "cancellationDetails", { get: () => details.current });
  if (options.infoReads !== undefined) {
    const info = ctx.info;
    let reads = 0;
    Object.defineProperty(ctx, "info", {
      get: () => {
        reads += 1;
        if (reads > (options.infoReads ?? 0)) throw new Error(PLANTED);
        return info;
      },
    });
  }
  for (const name of options.brokenReads ?? []) {
    Object.defineProperty(ctx, name, {
      get: () => {
        throw new Error(PLANTED);
      },
    });
  }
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
  const throwOn = options.throwOn ?? [];
  const rejectOn = options.rejectOn ?? [];
  const write = logger.info.bind(logger);
  // A plain function, not a spy: a spy handles every promise it returns, hiding an unhandled one.
  logger.info = (fields: unknown, msg?: string) => {
    if (msg !== undefined && throwOn.includes(msg)) throw new Error("logger down");
    if (msg !== undefined && rejectOn.includes(msg))
      return Promise.reject(new Error("logger down"));
    write(fields, msg);
    if (options.poisonFields && typeof fields === "object" && fields !== null) {
      Object.defineProperty(fields, "poison", {
        enumerable: true,
        get: () => {
          throw new Error("poisoned");
        },
      });
    }
    return undefined;
  };
  const controller = new AbortController();
  const details = { current: undefined as unknown };
  const ctx = fakeContext(controller, details, options);
  activity.current = ctx;
  const execute = expectDefined(
    logActivityAttempts(logger, options.keys)(ctx).inbound?.execute,
    "execute",
  );
  let bodyRuns = 0;
  const settled = execute(options.input ?? { args: options.args ?? [], headers: {} }, async () => {
    bodyRuns += 1;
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
    bodyRuns: () => bodyRuns,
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

const TURN_ID = "0193f1a2-7b3c-7d4e-8f50-6a7b8c9d0e1f";
const CONVERSATION_ID = "0193f1a2-7b3c-7d4e-8f50-6a7b8c9d0e2a";
const RUN_ID = "0193f1a2-7b3c-7d4e-8f50-6a7b8c9d0e3b";
const STARTED = "activity attempt started";
const ENDED = "activity attempt ended";

const IDS = {
  activityType: "llmIteration",
  activityId: "7",
  attempt: 2,
  workflowType: "handleMessage",
  runId: RUN_ID,
};

/** Waits a real macrotask, after which Node has reported any rejection left unhandled. */
async function unhandledRejections(run: () => Promise<void>): Promise<unknown[]> {
  vi.useRealTimers();
  const seen: unknown[] = [];
  const listener = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on("unhandledRejection", listener);
  try {
    await run();
    await new Promise((resolve) => setTimeout(resolve, 10));
  } finally {
    process.off("unhandledRejection", listener);
  }
  return seen;
}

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
        "workflowType",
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
      args: [{ turnId: TURN_ID, generation: 1, iteration: 3, text: PLANTED }],
      next: async () => ({ kind: "continue" }),
    });
    await run.settled;
    expect(keys).toHaveBeenCalledWith({
      activityType: "llmIteration",
      attempt: 2,
      args: [{ turnId: TURN_ID, generation: 1, iteration: 3, text: PLANTED }],
    });
    for (const line of run.lines) {
      expect(line).toMatchObject({ turnId: TURN_ID, generation: 1, lease: 12 });
      expect(line).not.toHaveProperty("prompt");
      expect(line).not.toHaveProperty("iteration");
    }
  });

  it("keeps a key only when its value has the key's type", async () => {
    const run = attempt({
      // Intentionally invalid values, as an extractor's answer could hold at run time.
      keys: () =>
        ({
          turnId: "Alice",
          conversationId: { id: CONVERSATION_ID },
          generation: 1.5,
          iteration: -1,
          position: Number.MAX_SAFE_INTEGER + 1,
          lease: 12,
        }) as unknown as AttemptKeys,
      next: async () => ({ kind: "continue" }),
    });
    await run.settled;
    for (const line of run.lines) {
      expect(line).toMatchObject({ lease: 12 });
      for (const name of ["turnId", "conversationId", "generation", "iteration", "position"]) {
        expect(line).not.toHaveProperty(name);
      }
    }
    const valid = attempt({
      keys: () => ({ turnId: TURN_ID, conversationId: CONVERSATION_ID, iteration: 0, position: 3 }),
      next: async () => undefined,
    });
    await valid.settled;
    expect(endLine(valid)).toMatchObject({
      turnId: TURN_ID,
      conversationId: CONVERSATION_ID,
      iteration: 0,
      position: 3,
    });
  });

  it("runs the activity and writes both lines without keys when the extractor throws", async () => {
    const result = { kind: "final" };
    const run = attempt({
      keys: () => {
        throw new Error(PLANTED);
      },
      next: async () => result,
    });
    expect(await run.settled).toBe(result);
    expect(run.bodyRuns()).toBe(1);
    expect(run.lines).toHaveLength(2);
    for (const line of run.lines) {
      expect(line).toMatchObject({ ...IDS, keys: "extractor_failed" });
    }
    expect(endLine(run)).toMatchObject({ settled: "returned", outcome: "final" });
    expect(run.raw).not.toContain("Alice");
  });

  it("returns the activity's result and rethrows its error unchanged when the logger throws", async () => {
    const result = { kind: "final" };
    const ending = attempt({ throwOn: [ENDED], next: async () => result });
    expect(await ending.settled).toBe(result);
    expect(ending.bodyRuns()).toBe(1);

    const both = attempt({ throwOn: [STARTED, ENDED], next: async () => result });
    expect(await both.settled).toBe(result);
    expect(both.bodyRuns()).toBe(1);

    const error = ApplicationFailure.create({ type: "provider_unavailable" });
    const failing = attempt({ throwOn: [STARTED, ENDED], next: () => Promise.reject(error) });
    await expect(failing.settled).rejects.toBe(error);
    expect(failing.bodyRuns()).toBe(1);
  });

  it("returns the result and rethrows the error unchanged when reading either throws", async () => {
    const result = {
      get ok(): boolean {
        throw new Error(PLANTED);
      },
    };
    const returning = attempt({ next: async () => result });
    expect(await returning.settled).toBe(result);
    expect(endLine(returning)).toMatchObject({ settled: "returned", outcome: "other" });

    const error = Object.defineProperty(ApplicationFailure.create({}), "type", {
      get: () => {
        throw new Error(PLANTED);
      },
    });
    const failing = attempt({ next: () => Promise.reject(error) });
    await expect(failing.settled).rejects.toBe(error);
    expect(endLine(failing)).toMatchObject({ settled: "failed", failureType: "other" });
    expect(returning.raw + failing.raw).not.toContain("Alice");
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

  it("writes no content planted in arguments, keys, results, failure types or messages", async () => {
    // The extractor hands planted content back under every permitted key, as a careless one could.
    const keys: AttemptKeyExtractor = ({ args }) =>
      ({
        turnId: PLANTED,
        conversationId: args,
        generation: PLANTED,
        iteration: { text: PLANTED },
        position: [PLANTED],
        lease: PLANTED,
      }) as unknown as AttemptKeys;
    const runs = [
      attempt({
        keys,
        args: [PLANTED, { text: PLANTED }],
        next: async () => ({ kind: PLANTED, text: PLANTED }),
      }),
      attempt({
        keys,
        args: [{ text: PLANTED }],
        next: async () => ({ ok: true, value: { kind: "final", reply: PLANTED } }),
      }),
      attempt({
        keys,
        args: [{ text: PLANTED }],
        next: async () => ({ ok: false, error: { kind: PLANTED, detail: PLANTED } }),
      }),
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
    expect(endLine(expectDefined(runs[2])).outcome).toBe("other");
    expect(endLine(expectDefined(runs[3])).failureType).toBe("other");
  });

  it("writes no workflow id, which can hold a stage slug, on either line", async () => {
    const run = attempt({ workflowId: "gate-review-alice-smith", next: async () => undefined });
    await run.settled;
    expect(run.lines).toHaveLength(2);
    expect(run.raw).not.toContain("alice");
    for (const line of run.lines) expect(line).not.toHaveProperty("workflowId");
  });

  it("runs the activity once when reading its arguments throws", async () => {
    const result = { kind: "final" };
    const input = {
      headers: {},
      get args(): unknown[] {
        throw new Error(PLANTED);
      },
    };
    const run = attempt({ input, keys: () => ({}), next: async () => result });
    expect(await run.settled).toBe(result);
    expect(run.bodyRuns()).toBe(1);
    for (const line of run.lines) expect(line).toMatchObject({ keys: "extractor_failed" });
  });

  it("counts an extractor that returns a promise as failed, and leaves no rejection unhandled", async () => {
    // Intentionally not synchronous, as the extractor's contract requires.
    const keys = (async () => {
      throw new Error(PLANTED);
    }) as unknown as AttemptKeyExtractor;
    let run: Attempt | undefined;
    const unhandled = await unhandledRejections(async () => {
      run = attempt({ keys, next: async () => ({ kind: "final" }) });
      await run.settled;
    });
    expect(unhandled).toEqual([]);
    for (const line of expectDefined(run, "run").lines) {
      expect(line).toMatchObject({ keys: "extractor_failed" });
    }
  });

  it("leaves no rejection unhandled when the logger returns a rejected promise", async () => {
    const result = { kind: "final" };
    let run: Attempt | undefined;
    const unhandled = await unhandledRejections(async () => {
      run = attempt({ rejectOn: [STARTED, ENDED], next: async () => result });
      expect(await run.settled).toBe(result);
    });
    expect(unhandled).toEqual([]);
    expect(expectDefined(run, "run").bodyRuns()).toBe(1);
  });

  it("marks a line whose attempt reads failed: the ids, the cancellation, the beat record", async () => {
    const ids = attempt({ brokenReads: ["info"], next: async () => ({ kind: "final" }) });
    await ids.settled;
    for (const line of ids.lines) expect(line).toMatchObject({ context: "read_failed" });

    const cancellation = attempt({
      brokenReads: ["cancellationSignal"],
      next: async () => ({ kind: "final" }),
    });
    await cancellation.settled;
    expect(cancellation.lines[0]).not.toHaveProperty("context");
    expect(endLine(cancellation)).toMatchObject({ ...IDS, context: "read_failed" });

    activity.beatRecordThrows = true;
    try {
      const beats = attempt({ next: async () => ({ kind: "final" }) });
      await beats.settled;
      expect(beats.lines[0]).not.toHaveProperty("context");
      expect(endLine(beats)).toMatchObject({ ...IDS, context: "read_failed" });
    } finally {
      activity.beatRecordThrows = false;
    }
    const raw = ids.raw + cancellation.raw;
    expect(raw).not.toContain("Alice");
  });

  it("returns the result and rethrows the error unchanged when the logger poisons its fields", async () => {
    const result = { kind: "final" };
    const returning = attempt({ poisonFields: true, next: async () => result });
    expect(await returning.settled).toBe(result);
    expect(returning.lines).toHaveLength(2);

    const error = ApplicationFailure.create({ type: "provider_unavailable" });
    const failing = attempt({ poisonFields: true, next: () => Promise.reject(error) });
    await expect(failing.settled).rejects.toBe(error);
    expect(failing.lines).toHaveLength(2);
  });

  it("reads the attempt's context once, for its ids and the extractor alike", async () => {
    const keys = vi.fn<AttemptKeyExtractor>(() => ({ turnId: TURN_ID }));
    const once = attempt({ infoReads: 1, keys, next: async () => ({ kind: "final" }) });
    await once.settled;
    for (const line of once.lines) {
      expect(line).toMatchObject({ ...IDS, turnId: TURN_ID });
      expect(line).not.toHaveProperty("keys");
      expect(line).not.toHaveProperty("context");
    }

    const unread = vi.fn<AttemptKeyExtractor>(() => ({ turnId: TURN_ID }));
    const failed = attempt({ infoReads: 0, keys: unread, next: async () => ({ kind: "final" }) });
    await failed.settled;
    expect(unread).not.toHaveBeenCalled();
    for (const line of failed.lines) {
      expect(line).toMatchObject({ context: "read_failed" });
      expect(line).not.toHaveProperty("keys");
      expect(line).not.toHaveProperty("turnId");
    }
  });
});
