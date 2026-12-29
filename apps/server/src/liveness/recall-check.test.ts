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

/** Numbers in [0, 1) that a seed repeats (mulberry32). */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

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
    provider,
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

  it.each(["the recall", "the probe"] as const)(
    "discounts the failed probes from before a recall that works, when %s ends first",
    async (first) => {
      const h = await working();
      h.hindsight.turnsFail = true;
      h.hindsight.probesFail = true;
      await h.recall();
      await h.ticks(5);
      expect(h.probe).toHaveBeenCalledTimes(2);

      const works = Promise.withResolvers<{ memories: [] }>();
      vi.mocked(h.provider.recall).mockReturnValueOnce(works.promise);
      const slow = h.recall();
      const fails = Promise.withResolvers<void>();
      h.probe.mockReturnValueOnce(fails.promise);
      await h.recall();
      const ends = [
        async () => {
          works.resolve({ memories: [] });
          await slow;
        },
        async () => {
          fails.reject(broken());
          await settle();
        },
      ];
      h.clock.now += BOUNDS.probeEveryMs;
      h.check.evaluate(h.clock.now);
      expect(h.probe).toHaveBeenCalledTimes(3);
      for (const end of first === "the recall" ? ends : ends.toReversed()) await end();

      expect(h.check.available()).toBe(true);
      await h.ticks(20);
      expect(h.probe).toHaveBeenCalledTimes(3);
      expect(await h.tick()).toEqual(PASS);
    },
  );

  it("stays up when a probe fails during every working recall, for an hour", async () => {
    const h = harness();
    h.hindsight.probesFail = true;
    for (let minute = 0; minute < 60; minute += 1) {
      const works = Promise.withResolvers<{ memories: [] }>();
      vi.mocked(h.provider.recall).mockReturnValueOnce(works.promise);
      const slow = h.recall();
      // Another query draws an error, so a probe is due.
      h.hindsight.turnsFail = true;
      await h.recall();
      await h.tick();
      works.resolve({ memories: [] });
      await slow;
      expect(h.check.available()).toBe(true);
      expect(await h.tick()).toEqual(PASS);
      await h.ticks(2);
    }
    expect(h.probe.mock.calls.length).toBeGreaterThan(50);
  });

  it("doesn't count a probe that began before a recall worked towards a later outage", async () => {
    const h = harness();
    const stale = Promise.withResolvers<void>();
    h.probe.mockReturnValueOnce(stale.promise);
    await h.tick();
    await h.recall();
    h.hindsight.turnsFail = true;
    h.hindsight.probesFail = true;
    await h.recall();
    stale.reject(broken());
    await settle();

    // Past the first tick the boot probe took: two fresh probes, then the third.
    await h.ticks(8);
    expect(h.probe).toHaveBeenCalledTimes(3);
    expect(h.check.available()).toBe(true);
    await h.ticks(4);
    expect(h.probe).toHaveBeenCalledTimes(4);
    expect(h.check.available()).toBe(false);
  });

  it("lets a recall that works settle one that failed beside it, until the next fails", async () => {
    const h = await working();
    const works = Promise.withResolvers<{ memories: [] }>();
    vi.mocked(h.provider.recall).mockReturnValueOnce(works.promise);
    const slow = h.recall();
    h.hindsight.turnsFail = true;
    h.hindsight.probesFail = true;
    await h.recall();
    works.resolve({ memories: [] });
    await slow;
    await h.ticks(20);
    expect(h.probe).not.toHaveBeenCalled();

    await h.recall();
    await h.ticks(9);
    expect(h.check.available()).toBe(false);
  });

  it("doesn't count towards flapping a failure from before a recall that worked", async () => {
    const h = await working();
    h.hindsight.turnsFail = true;
    for (let i = 0; i < 4; i += 1) {
      await h.recall();
      const probe = Promise.withResolvers<void>();
      h.probe.mockReturnValueOnce(probe.promise);
      await h.ticks(4);
      const works = Promise.withResolvers<{ memories: [] }>();
      vi.mocked(h.provider.recall).mockReturnValueOnce(works.promise);
      const slow = h.recall();
      await h.recall();
      works.resolve({ memories: [] });
      await slow;
      probe.resolve();
      await settle();
      expect(await h.tick()).toEqual(PASS);
    }
    // Two more after the last working recall, each contradicted.
    for (let i = 0; i < 2; i += 1) {
      await h.recall();
      await h.ticks(5);
    }
    expect(await h.tick()).toEqual(PASS);
  });

  it("is down exactly after three failed probes that started after the last success", async () => {
    const seen = { down: 0, flapping: 0 };
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = seededRandom(seed);
      const failing = { turn: random(), probe: random() };
      const h = harness();
      let step = 0;
      let lastSuccess = -1;
      let lastTurnSuccess = -1;
      let turnFailures: number[] = [];
      let probeFailures: number[] = [];
      type Pending = { startedAt: number; end: PromiseWithResolvers<void> };
      const turns: Pending[] = [];
      const probes: Pending[] = [];
      const begin = (into: Pending[]) => {
        const end = Promise.withResolvers<void>();
        into.push({ startedAt: step, end });
        return end.promise;
      };
      h.probe.mockImplementation(() => begin(probes));
      vi.mocked(h.provider.recall).mockImplementation(async () => {
        await begin(turns);
        return { memories: [] };
      });
      for (; step < 80; step += 1) {
        const move = random();
        if (move < 0.35) {
          h.clock.now += TICK_MS;
          h.check.evaluate(h.clock.now);
        } else if (move < 0.55) void h.recall();
        else {
          const kind = random() < 0.5 ? "turn" : "probe";
          const from = kind === "turn" ? turns : probes;
          const [ended] = from.splice(Math.floor(random() * from.length), 1);
          if (ended === undefined) continue;
          if (random() < failing[kind]) {
            ended.end.reject(broken());
            (kind === "turn" ? turnFailures : probeFailures).push(ended.startedAt);
          } else {
            ended.end.resolve();
            lastSuccess = step;
            if (kind === "turn") lastTurnSuccess = step;
          }
        }
        await settle();
        probeFailures = probeFailures.filter((at) => at > lastSuccess);
        turnFailures = turnFailures.filter((at) => at > lastTurnSuccess);
        const where = `seed ${seed}, step ${step}`;
        expect(h.check.available(), where).toBe(probeFailures.length < BOUNDS.downAfterProbes);
        const { reason } = { reason: undefined, ...h.check.evaluate(h.clock.now) };
        if (reason === "failed") seen.down += 1;
        if (reason === "flapping") {
          seen.flapping += 1;
          expect(turnFailures.length, where).toBeGreaterThanOrEqual(BOUNDS.unexplainedAfter);
        }
      }
    }
    expect(seen.down).toBeGreaterThan(100);
    expect(seen.flapping).toBeGreaterThan(100);
  });

  it("hands a recall's result and its error to the caller unchanged", async () => {
    const h = await working();
    const signal = new AbortController().signal;
    await expect(h.memory.recall("bank", "q", { signal })).resolves.toEqual({ memories: [] });
    h.hindsight.turnsFail = true;
    await expect(h.memory.recall("bank", "q")).rejects.toThrow("could not embed 'my secret'");
  });
});
