import { describe, expect, it } from "vitest";
import { describeCheck, hasCheck, NOTHING_CHECKED } from "./verify-command.js";

describe("hasCheck", () => {
  it.each(["true", " true\n", "", "  "])("%j checks nothing", (command) => {
    expect(hasCheck(command)).toBe(false);
    expect(describeCheck(command)).toContain(NOTHING_CHECKED);
  });

  it.each(["pnpm test", "true && pnpm test"])("%j is a check, named as it is", (command) => {
    expect(hasCheck(command)).toBe(true);
    expect(describeCheck(command)).toBe(command);
  });
});
