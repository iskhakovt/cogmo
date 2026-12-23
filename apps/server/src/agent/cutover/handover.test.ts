import { describe, expect, it } from "vitest";
import { cutoverAt, rebuildAt } from "../../test/handovers.js";
import { rearmsAfter } from "./handover.js";

const at = new Date("2026-12-08T12:00:00Z");
const HOUR = 60 * 60 * 1000;
const hoursBefore = (hours: number) => new Date(at.getTime() - hours * HOUR);

describe("rearmsAfter", () => {
  it.each([
    ["the step's window before the stop", cutoverAt(at, hoursBefore(3)), hoursBefore(4)],
    ["a day at most, for an older stop", cutoverAt(at, hoursBefore(23.5)), hoursBefore(24)],
    ["nothing, with no row before the cutover", cutoverAt(at, null), null],
    ["the whole day before a rebuild", rebuildAt(at), hoursBefore(24)],
  ])("reads %s", (_name, handover, after) => {
    expect(rearmsAfter(handover, HOUR)).toEqual(after);
  });
});
