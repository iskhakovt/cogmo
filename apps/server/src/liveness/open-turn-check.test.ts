import { afterEach, describe, expect, it, vi } from "vitest";
import type { TurnLiveness } from "../agent/store/index.js";
import { logger } from "../logger.js";
import { type OpenTurnCheckBounds, openTurnCheck } from "./open-turn-check.js";

const NOW = new Date("2026-12-10T09:00:00.000Z");
const BOUNDS: OpenTurnCheckBounds = {
  openAfterMs: 30 * 60_000,
  waitingAfterMs: 15 * 60_000,
  unreadAfterMs: 5 * 60_000,
  readDeadlineMs: 10_000,
};
const CONVERSATION = "0194a000-0000-7000-8000-000000000001";
const TURN = "0194a000-0000-7000-8000-000000000002";
const INBOUND = "0194a000-0000-7000-8000-000000000003";
const PAUSED_CONVERSATION = "0194a000-0000-7000-8000-000000000004";
const PAUSED_TURN = "0194a000-0000-7000-8000-000000000005";

const settle = () => new Promise((resolve) => setImmediate(resolve));

function openFor(ageMs: number): TurnLiveness["openTurn"] {
  return { conversationId: CONVERSATION, turnId: TURN, ageMs };
}

function pausedFor(ageMs: number): TurnLiveness["pausedTurn"] {
  return { conversationId: PAUSED_CONVERSATION, turnId: PAUSED_TURN, ageMs };
}

function waitingFor(ageMs: number): TurnLiveness["waiting"] {
  return { conversationId: CONVERSATION, inboundId: INBOUND, ageMs };
}

describe("openTurnCheck", () => {
  const clock = { now: NOW };

  afterEach(() => {
    clock.now = NOW;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function start(result: () => Promise<TurnLiveness>) {
    const read = vi.fn(result);
    const check = openTurnCheck({ read, wall: () => clock.now, bounds: BOUNDS });
    return { check, read };
  }

  async function readingOver(value: TurnLiveness) {
    const { check } = start(async () => value);
    check.evaluate(0);
    await settle();
    return check.evaluate(0);
  }

  it("is the turn-batching entry", () => {
    const { check } = start(async () => ({ openTurn: null, pausedTurn: null, waiting: null }));
    expect([check.check, check.componentId]).toEqual(["turns:open", "turn-batching"]);
  });

  it("passes before the first read, and with nothing open or waiting", async () => {
    const { check } = start(() => new Promise(() => {}));
    expect(check.evaluate(0)).toEqual({ status: "pass", observedValue: null });
    expect(await readingOver({ openTurn: null, pausedTurn: null, waiting: null })).toEqual({
      status: "pass",
      observedValue: 0,
    });
  });

  it("passes with a turn open just under 30 minutes, and warns wedged at 30", async () => {
    expect(
      await readingOver({ openTurn: openFor(30 * 60_000 - 1), pausedTurn: null, waiting: null }),
    ).toEqual({
      status: "pass",
      observedValue: 1799,
    });
    expect(
      await readingOver({ openTurn: openFor(30 * 60_000), pausedTurn: null, waiting: null }),
    ).toEqual({
      status: "warn",
      reason: "wedged",
      output: "wedged: a turn has been open for too long",
      observedValue: 1800,
      detail: `conversation=${CONVERSATION} turn=${TURN} age=1800s`,
    });
  });

  it("passes with a row waiting just under 15 minutes, and warns stale at 15", async () => {
    expect(
      await readingOver({ openTurn: null, pausedTurn: null, waiting: waitingFor(15 * 60_000 - 1) }),
    ).toEqual({
      status: "pass",
      observedValue: 899,
    });
    expect(
      await readingOver({ openTurn: null, pausedTurn: null, waiting: waitingFor(15 * 60_000) }),
    ).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: a message has waited too long with no turn to answer it",
      observedValue: 900,
      detail: `conversation=${CONVERSATION} inbound=${INBOUND} age=900s`,
    });
  });

  it("puts a wedged turn ahead of a waiting row", async () => {
    const reading = await readingOver({
      openTurn: openFor(31 * 60_000),
      pausedTurn: null,
      waiting: waitingFor(60 * 60_000),
    });
    expect(reading).toMatchObject({ status: "warn", reason: "wedged", observedValue: 1860 });
  });

  it("passes with the larger age when neither is past its threshold", async () => {
    expect(
      await readingOver({
        openTurn: openFor(20 * 60_000),
        pausedTurn: null,
        waiting: waitingFor(60_000),
      }),
    ).toEqual({ status: "pass", observedValue: 1200 });
  });

  it("warns retrying on any paused turn, just paused or past the pause ceiling", async () => {
    for (const ageMs of [0, 25 * 60 * 60_000]) {
      const age = ageMs / 1000;
      expect(
        await readingOver({ openTurn: null, pausedTurn: pausedFor(ageMs), waiting: null }),
      ).toEqual({
        status: "warn",
        reason: "retrying",
        output: "retrying: a turn is paused, waiting for its model provider",
        observedValue: age,
        detail: `conversation=${PAUSED_CONVERSATION} turn=${PAUSED_TURN} age=${age}s`,
      });
    }
  });

  it("puts a wedged turn ahead of an older paused turn", async () => {
    const reading = await readingOver({
      openTurn: openFor(30 * 60_000),
      pausedTurn: pausedFor(60 * 60_000),
      waiting: null,
    });
    expect(reading).toMatchObject({ status: "warn", reason: "wedged", observedValue: 1800 });
  });

  it("puts a row waiting past 15 minutes in another conversation ahead of a paused turn", async () => {
    const reading = await readingOver({
      openTurn: openFor(30 * 60_000 - 1),
      pausedTurn: pausedFor(60 * 60_000),
      waiting: waitingFor(15 * 60_000),
    });
    expect(reading).toMatchObject({
      status: "warn",
      reason: "stale",
      observedValue: 900,
      detail: `conversation=${CONVERSATION} inbound=${INBOUND} age=900s`,
    });
  });

  it("warns retrying for a paused turn while no open turn is wedged and no row waits past 15 minutes", async () => {
    const reading = await readingOver({
      openTurn: openFor(30 * 60_000 - 1),
      pausedTurn: pausedFor(60_000),
      waiting: waitingFor(15 * 60_000 - 1),
    });
    expect(reading).toMatchObject({
      status: "warn",
      reason: "retrying",
      observedValue: 60,
      detail: `conversation=${PAUSED_CONVERSATION} turn=${PAUSED_TURN} age=60s`,
    });
  });

  it("reads a negative age as zero", async () => {
    expect(
      await readingOver({ openTurn: null, pausedTurn: null, waiting: waitingFor(-2_000) }),
    ).toEqual({
      status: "pass",
      observedValue: 0,
    });
  });

  it("keeps one read in flight", () => {
    const { check, read } = start(() => new Promise(() => {}));
    check.evaluate(0);
    check.evaluate(0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("keeps the last result on a failed read, and warns stale once no read has succeeded for 5 minutes", async () => {
    vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const results: Array<() => Promise<TurnLiveness>> = [
      async () => ({ openTurn: openFor(31 * 60_000), pausedTurn: null, waiting: null }),
      async () => Promise.reject(new Error("db down")),
    ];
    const { check } = start(() =>
      (results.shift() ?? (async () => Promise.reject(new Error("db down"))))(),
    );

    check.evaluate(0);
    await settle();
    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "wedged" });
    await settle();

    clock.now = new Date(NOW.getTime() + 5 * 60_000);
    expect(check.evaluate(0)).toMatchObject({ status: "warn", reason: "wedged" });
    clock.now = new Date(NOW.getTime() + 5 * 60_000 + 1_000);
    expect(check.evaluate(0)).toEqual({
      status: "warn",
      reason: "stale",
      output: "stale: open turns could not be read for too long",
      observedValue: 301,
      detail: null,
    });
  });
});
