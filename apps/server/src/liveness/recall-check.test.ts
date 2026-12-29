import { afterEach, describe, expect, it, vi } from "vitest";
import { mockMemoryProvider } from "../test/factories.js";
import { ClassifiedError } from "../util/loggable-error.js";
import { type RecallCheckBounds, recallCheck } from "./recall-check.js";

const BOUNDS: RecallCheckBounds = {
  probeEveryMs: 60_000,
  probeDeadlineMs: 30_000,
  downAfterProbes: 3,
  unexplainedAfter: 3,
};
const TICK_MS = 15_000;
const PASS = { status: "pass", observedValue: null };
const DOWN = {
  status: "warn",
  reason: "failed",
  output: "failed: memory recall keeps failing, so turns go on without memories",
};

const settle = () => new Promise((resolve) => setImmediate(resolve));
const broken = () => new ClassifiedError("could not embed 'my secret'", "server", 500);

afterEach(() => {
  vi.restoreAllMocks();
});

/** A check whose Hindsight a test breaks and mends, for turns and probes apart. */
function harness() {
  const clock = { now: 0 };
  const hindsight = { turnsFail: false, probesFail: false };
  const probe = vi.fn(async (_signal: AbortSignal) => {
    if (hindsight.probesFail) throw broken();
  });
  const provider = mockMemoryProvider({
    recall: vi.fn(async () => {
      if (hindsight.turnsFail) throw broken();
      return { memories: [] };
    }),
  });
  const check = recallCheck({ probe, monotonic: () => clock.now, bounds: BOUNDS });
  const memory = check.observe(provider);
  const tick = async () => {
    check.evaluate(clock.now);
    await settle();
    const reading = check.evaluate(clock.now);
    clock.now += TICK_MS;
    return reading;
  };
  return {
    check,
    clock,
    hindsight,
    probe,
    memory,
    tick,
    ticks: async (n: number) => {
      for (let i = 0; i < n; i += 1) await tick();
    },
    recall: (signal?: AbortSignal) =>
      memory.recall("bank", "q", signal === undefined ? {} : { signal }).catch(() => undefined),
  };
}

/** A harness past its boot probe, with recall working. */
async function working() {
  const h = harness();
  await h.tick();
  h.clock.now += BOUNDS.probeEveryMs;
  h.probe.mockClear();
  return h;
}

async function down() {
  const h = await working();
  h.hindsight.turnsFail = true;
  h.hindsight.probesFail = true;
  await h.recall();
  await h.ticks(9);
  expect(h.check.available()).toBe(false);
  return h;
}

describe("recallCheck", () => {
  it("probes once at boot, then not while recall works", async () => {
    const h = harness();
    await h.ticks(20);
    expect(h.probe).toHaveBeenCalledTimes(1);
    await h.recall();
    expect(await h.tick()).toEqual(PASS);
    expect(h.probe).toHaveBeenCalledTimes(1);
  });

  it("doesn't warn on one failed recall that a probe contradicts", async () => {
    const h = await working();
    h.hindsight.turnsFail = true;
    await h.recall();
    expect(await h.tick()).toEqual(PASS);
    expect(h.check.available()).toBe(true);
    await h.ticks(20);
    expect(h.probe).toHaveBeenCalledTimes(1);
  });

  it("warns at the third failed probe, a minute apart, after one failed recall", async () => {
    const h = await working();
    h.hindsight.probesFail = true;
    h.hindsight.turnsFail = true;
    const failedAt = h.clock.now;
    await h.recall();

    // The first probe, then one every fourth tick.
    await h.ticks(8);
    expect(h.probe).toHaveBeenCalledTimes(2);
    expect(h.check.available()).toBe(true);
    const at = h.clock.now;
    expect(await h.tick()).toEqual({
      ...DOWN,
      observedValue: (at - failedAt) / 1000,
      detail: "error=ClassifiedError status=500",
    });
    expect(h.check.available()).toBe(false);
  });

  it("warns after a restart into an outage, with no traffic", async () => {
    const h = harness();
    h.hindsight.probesFail = true;
    await h.ticks(8);
    expect(h.check.available()).toBe(true);
    expect(await h.tick()).toMatchObject(DOWN);
  });

  it("passes again once a probe works, with no traffic", async () => {
    const h = await down();
    h.hindsight.probesFail = false;
    await h.ticks(4);
    expect(await h.tick()).toEqual(PASS);
    expect(h.check.available()).toBe(true);
  });

  it("passes again once a recall the model asked for works", async () => {
    const h = await down();
    h.hindsight.turnsFail = false;
    await h.recall();
    expect(h.check.available()).toBe(true);
    expect(await h.tick()).toEqual(PASS);
  });

  it("starts the count of failed probes over once a recall works between them", async () => {
    const h = await working();
    h.hindsight.probesFail = true;
    h.hindsight.turnsFail = true;
    await h.recall();
    await h.ticks(5);
    expect(h.probe).toHaveBeenCalledTimes(2);

    h.hindsight.turnsFail = false;
    await h.recall();
    h.hindsight.turnsFail = true;
    await h.recall();
    await h.ticks(8);
    expect(h.probe).toHaveBeenCalledTimes(4);
    expect(h.check.available()).toBe(true);
  });

  it("warns at three failures in a row a probe contradicted, without skipping, until one works", async () => {
    const h = await working();
    h.hindsight.turnsFail = true;
    for (let i = 0; i < 2; i += 1) {
      await h.recall();
      await h.ticks(5);
    }
    expect(await h.tick()).toEqual(PASS);
    await h.recall();
    await h.ticks(5);
    expect(await h.tick()).toEqual({
      status: "warn",
      reason: "flapping",
      output: "flapping: turns' memory recalls keep failing while a test recall works",
      observedValue: null,
      detail: "error=ClassifiedError status=500",
    });
    expect(h.check.available()).toBe(true);

    h.hindsight.turnsFail = false;
    await h.recall();
    expect(await h.tick()).toEqual(PASS);
  });

  it("counts the failures of an outage as explained once it ends", async () => {
    const h = await working();
    h.hindsight.turnsFail = true;
    for (let i = 0; i < 2; i += 1) {
      await h.recall();
      await h.ticks(5);
    }
    h.hindsight.probesFail = true;
    await h.recall();
    await h.ticks(9);
    expect(h.check.available()).toBe(false);
    h.hindsight.probesFail = false;
    await h.ticks(5);
    await h.recall();
    await h.ticks(5);
    expect(await h.tick()).toEqual(PASS);
  });

  it("takes a recall its caller aborted for no evidence", async () => {
    const h = await working();
    h.hindsight.turnsFail = true;
    await h.recall(AbortSignal.abort());
    await h.ticks(5);
    expect(h.probe).not.toHaveBeenCalled();
  });

  it("runs one probe at a time, under its deadline", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const h = harness();
    const hung = Promise.withResolvers<void>();
    h.probe.mockReturnValueOnce(hung.promise);
    await h.ticks(20);
    expect(h.probe).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(BOUNDS.probeDeadlineMs);
    expect(h.probe).toHaveBeenCalledWith(timeout.mock.results[0]?.value);

    hung.reject(broken());
    await settle();
    await h.tick();
    expect(h.probe).toHaveBeenCalledTimes(2);
  });

  it("settles a failure with a probe that started after it, not one already running", async () => {
    const h = harness();
    const early = Promise.withResolvers<void>();
    h.probe.mockReturnValueOnce(early.promise);
    await h.tick();
    h.hindsight.turnsFail = true;
    h.hindsight.probesFail = true;
    await h.recall();
    early.resolve();
    await settle();

    await h.ticks(12);
    expect(h.probe).toHaveBeenCalledTimes(4);
    expect(h.check.available()).toBe(false);
  });

  it("stays down when a recall fails while a probe that then passes runs", async () => {
    const h = await down();
    const early = Promise.withResolvers<void>();
    h.probe.mockReturnValueOnce(early.promise);
    await h.ticks(4);
    await h.recall();
    early.resolve();
    await settle();
    expect(h.check.available()).toBe(false);
    h.hindsight.probesFail = false;
    await h.ticks(5);
    expect(h.check.available()).toBe(true);
  });

  it("hands a recall's result and its error to the caller unchanged", async () => {
    const h = await working();
    const signal = new AbortController().signal;
    await expect(h.memory.recall("bank", "q", { signal })).resolves.toEqual({ memories: [] });
    h.hindsight.turnsFail = true;
    await expect(h.memory.recall("bank", "q")).rejects.toThrow("could not embed 'my secret'");
  });
});
