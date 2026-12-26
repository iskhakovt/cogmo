import { describe, expect, it } from "vitest";
import { skillSpec } from "../../test/skill-drafts.js";
import { specDrift } from "./spec-drift.js";

const { manifest: approved } = skillSpec({ schedule: "0 8 * * *", secrets: ["tides"] });

describe("specDrift", () => {
  it("finds none in the approved manifest, whatever its models declare", () => {
    expect(specDrift(approved, { ...approved, inputs: { type: "object" }, outputs: {} })).toEqual(
      [],
    );
  });

  it("names each field that changed, was added or was left out, with what was approved", () => {
    const { schedule: _, ...rest } = approved;
    const drift = specDrift(approved, {
      ...rest,
      secrets: ["tides", "bank"],
      dependencies: ["httpx==0.27.0"],
    });
    expect(drift).toHaveLength(3);
    expect(drift).toEqual(
      expect.arrayContaining([
        'spec_drift: schedule: SKILL.md must have "0 8 * * *", as the approved spec does',
        'spec_drift: secrets: SKILL.md must have ["tides"], as the approved spec does',
        "spec_drift: dependencies: SKILL.md must have [], as the approved spec does",
      ]),
    );
  });
});
