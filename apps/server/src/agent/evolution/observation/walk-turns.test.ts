import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../../db/index.js";
import { mockAgentStore } from "../../../test/factories.js";
import type { OpenTurn } from "../../store/index.js";
import type { ObservationPhaseValue } from "../../store/schema.js";
import { ExtractionUnavailableError, RetainUnavailableError } from "./failure.js";
import { recordTurnAttempt } from "./record-turn-attempt.js";
import type { ObserverLog, Settled } from "./settled.js";
import type { MemoryTurnOutcome } from "./turn-outcome.js";
import { type WalkablePlan, walkTurns } from "./walk-turns.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const LOG: ObserverLog = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };

function turn(id: string, fields: Partial<OpenTurn> = {}): OpenTurn {
  return {
    observationId: id,
    cursor: `cursor-${id}`,
    status: "pending",
    firstMessageId: `msg-${id}`,
    attempts: 0,
    ...fields,
  };
}

const APPLIED: MemoryTurnOutcome = {
  kind: "applied",
  byNetwork: { world: 1 },
  droppedNoEvidence: 0,
};

/**
 * Steps after their retries are spent: a listed step ends with its error's
 * name and message as the value the walk reads, and every other step runs.
 * Records the steps in order, as `<step>` or `<step>:<observationId>`.
 */
function harness(failing: ReadonlyMap<string, Error>) {
  const ids: string[] = [];
  async function settle<T>(id: string, run: () => Promise<T>): Promise<Settled<T>> {
    ids.push(id);
    const err = failing.get(id);
    if (err !== undefined) {
      return { ok: false, failure: { step: id, name: err.name, message: err.message } };
    }
    return { ok: true, value: await run() };
  }
  return { settle, ids };
}

function setup(opts: {
  plan: WalkablePlan;
  outcomes?: ReadonlyArray<MemoryTurnOutcome>;
  phase?: ObservationPhaseValue;
  failing?: ReadonlyMap<string, Error>;
  discover?: () => Promise<WalkablePlan>;
}) {
  const store = mockAgentStore();
  const queued = [...(opts.outcomes ?? [])];
  const observe = vi.fn(async (_turn: OpenTurn) => queued.shift() ?? APPLIED);
  const discover = vi.fn(opts.discover ?? (async () => opts.plan));
  const { settle, ids } = harness(opts.failing ?? new Map());
  const walk = () =>
    walkTurns({
      conversationId: "conv-1",
      phase: opts.phase ?? "memories",
      log: LOG,
      discover: () => settle("discover", discover),
      observe: (t) => settle(`observe:${t.observationId}`, () => observe(t)),
      recordAttempt: (attempt) =>
        settle(`attempt:${attempt.observationId}`, () =>
          recordTurnAttempt({ runInTx: fakeRunInTx, store }, attempt),
        ),
    });
  return { store, observe, discover, walk, ids };
}

describe("walkTurns", () => {
  it.each<ObservationPhaseValue>(["corrections", "memories"])(
    "plans discovery, then one %s step per planned turn, oldest first",
    async (phase) => {
      const plan = { turns: [turn("obs-1"), turn("obs-2")], remaining: 0 };
      const { observe, walk, ids } = setup({ plan, phase });

      const walked = await walk();

      expect(ids).toEqual(["discover", "observe:obs-1", "observe:obs-2"]);
      expect(observe.mock.calls.map(([t]) => t.observationId)).toEqual(["obs-1", "obs-2"]);
      expect(walked).toEqual({ plan, outcomes: [APPLIED, APPLIED], failed: false, remaining: 0 });
    },
  );

  it.each<MemoryTurnOutcome>([
    { kind: "held" },
    APPLIED,
    { kind: "skipped", reason: "empty" },
    { kind: "done", status: "applied" },
  ])("goes on to the next turn after $kind", async (first) => {
    const { observe, walk } = setup({
      plan: { turns: [turn("obs-1"), turn("obs-2")], remaining: 0 },
      outcomes: [first, APPLIED],
    });

    const walked = await walk();

    expect(observe).toHaveBeenCalledTimes(2);
    expect(walked.outcomes).toEqual([first, APPLIED]);
    expect(walked.failed).toBe(false);
  });

  it.each<MemoryTurnOutcome>([
    { kind: "taken", status: "extracted" },
    { kind: "retryLater", attempts: 1, failure: "parse" },
    { kind: "failed", attempts: 1, failure: "refusal" },
  ])("stops the phase at $kind", async (first) => {
    const { observe, walk } = setup({
      plan: { turns: [turn("obs-1"), turn("obs-2")], remaining: 0 },
      outcomes: [first],
    });

    const walked = await walk();

    expect(observe).toHaveBeenCalledOnce();
    expect(walked.outcomes).toEqual([first]);
    expect(walked.failed).toBe(false);
  });

  it.each([
    new ExtractionUnavailableError(new Error("overloaded")),
    new RetainUnavailableError(new Error("hindsight unreachable")),
  ])("counts nothing against a turn whose step failed for good with $name", async (err) => {
    const { store, observe, walk, ids } = setup({
      plan: { turns: [turn("obs-1"), turn("obs-2")], remaining: 0 },
      failing: new Map([["observe:obs-1", err]]),
    });

    const walked = await walk();

    expect(ids).toEqual(["discover", "observe:obs-1"]);
    expect(store.recordTurnAttempt).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(walked).toMatchObject({ outcomes: [], failed: true, remaining: 2 });
  });

  it("counts any other failure against the turn, on the status and count the plan read", async () => {
    const { store, walk, ids } = setup({
      plan: {
        turns: [turn("obs-1", { status: "extracted", attempts: 2 }), turn("obs-2")],
        remaining: 0,
      },
      failing: new Map([["observe:obs-1", new Error("connection reset")]]),
    });

    const walked = await walk();

    expect(ids).toEqual(["discover", "observe:obs-1", "attempt:obs-1"]);
    expect(store.recordTurnAttempt).toHaveBeenCalledWith(FAKE_TX, {
      id: "obs-1",
      from: "extracted",
      seen: 2,
      failure: { kind: "exhausted", message: "connection reset" },
      giveUp: true,
    });
    expect(walked).toMatchObject({
      outcomes: [{ kind: "failed", attempts: 3, failure: "exhausted" }],
      failed: true,
    });
  });

  it("stops the phase as failed when recording the attempt fails for good too", async () => {
    const { observe, walk, ids } = setup({
      plan: { turns: [turn("obs-1"), turn("obs-2")], remaining: 0 },
      failing: new Map([
        ["observe:obs-1", new Error("connection reset")],
        ["attempt:obs-1", new Error("connection reset")],
      ]),
    });

    const walked = await walk();

    expect(ids).toHaveLength(3);
    expect(observe).not.toHaveBeenCalled();
    expect(walked).toMatchObject({ outcomes: [], failed: true, remaining: 2 });
  });

  it("observes nothing when discovery fails for good", async () => {
    const { observe, walk } = setup({
      plan: { turns: [turn("obs-1")], remaining: 0 },
      failing: new Map([["discover", new Error("connection reset")]]),
    });

    expect(await walk()).toEqual({ plan: null, outcomes: [], failed: true, remaining: 0 });
    expect(observe).not.toHaveBeenCalled();
  });

  it("propagates a throw a step doesn't settle, from discovery, a turn or the attempt", async () => {
    // `/reflect` settles no failure: its steps' errors reach the caller.
    const bug = new Error("not a settled failure");
    const plan = { turns: [turn("obs-1")], remaining: 0 };

    await expect(
      setup({
        plan,
        discover: async () => {
          throw bug;
        },
      }).walk(),
    ).rejects.toBe(bug);

    const { store, observe, walk } = setup({ plan });
    observe.mockRejectedValueOnce(bug);
    await expect(walk()).rejects.toBe(bug);
    expect(store.recordTurnAttempt).not.toHaveBeenCalled();

    const counted = setup({
      plan,
      failing: new Map([["observe:obs-1", new Error("connection reset")]]),
    });
    vi.mocked(counted.store.recordTurnAttempt).mockRejectedValueOnce(bug);
    await expect(counted.walk()).rejects.toBe(bug);
  });

  describe("remaining", () => {
    it.each<{ name: string; outcomes: ReadonlyArray<MemoryTurnOutcome>; remaining: number }>([
      {
        name: "subtracts every turn that left the plan",
        outcomes: [APPLIED, { kind: "held" }, { kind: "skipped", reason: "empty" }],
        remaining: 5,
      },
      {
        name: "subtracts a done and a failed turn",
        outcomes: [
          { kind: "done", status: "applied" },
          { kind: "failed", attempts: 3, failure: "parse" },
        ],
        remaining: 6,
      },
      {
        name: "keeps a turn to retry and the turns after it",
        outcomes: [APPLIED, { kind: "retryLater", attempts: 1, failure: "parse" }],
        remaining: 7,
      },
      {
        name: "keeps a turn another run took and the turns after it",
        outcomes: [{ kind: "taken", status: "extracted" }],
        remaining: 8,
      },
    ])("$name", async ({ outcomes, remaining }) => {
      const { walk } = setup({
        plan: { turns: [turn("obs-1"), turn("obs-2"), turn("obs-3")], remaining: 5 },
        outcomes,
      });

      expect((await walk()).remaining).toBe(remaining);
    });

    it("subtracts a turn the exhausted step failed, and keeps one it counted to retry", async () => {
      const failing = new Map([["observe:obs-1", new Error("connection reset")]]);
      const plan = (attempts: number) => ({
        turns: [turn("obs-1", { attempts }), turn("obs-2")],
        remaining: 1,
      });

      const failed = await setup({ plan: plan(2), failing }).walk();
      const retried = await setup({ plan: plan(0), failing }).walk();

      expect(failed.remaining).toBe(2);
      expect(retried.remaining).toBe(3);
    });
  });
});
