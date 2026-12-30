import { describe, expect, it } from "vitest";
import { budgetWindowStart, dailyBudget, OBSERVER_TURN_CALLS_PER_DAY } from "./daily-budget.js";

const NOW = new Date("2026-05-05T12:00:00Z");
const HOUR = 60 * 60;

/** A fire recorded `hours` ago. */
const fire = (hours: number, modelCalls: number) => ({
  createdAt: new Date(NOW.getTime() - hours * HOUR * 1000),
  modelCalls,
});

describe("dailyBudget", () => {
  it("leaves what the window's fires haven't used", () => {
    expect(dailyBudget([], NOW)).toEqual({
      left: OBSERVER_TURN_CALLS_PER_DAY,
      resumesInSeconds: null,
    });
    expect(dailyBudget([fire(1, OBSERVER_TURN_CALLS_PER_DAY - 1)], NOW)).toEqual({
      left: 1,
      resumesInSeconds: null,
    });
  });

  it("is spent until its oldest fire leaves the window", () => {
    const fires = [fire(1, OBSERVER_TURN_CALLS_PER_DAY - 20), fire(20, 20)];

    expect(dailyBudget(fires, NOW)).toEqual({ left: 0, resumesInSeconds: 4 * HOUR });
  });

  it("waits for as many fires as it was passed by", () => {
    const fires = [fire(1, OBSERVER_TURN_CALLS_PER_DAY - 20), fire(20, 20), fire(10, 20)];

    expect(dailyBudget(fires, NOW)).toEqual({ left: 0, resumesInSeconds: 14 * HOUR });
  });

  it("opens its window a day back", () => {
    expect(budgetWindowStart(NOW)).toEqual(new Date("2026-05-04T12:00:00Z"));
  });
});
