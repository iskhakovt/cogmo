import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { expectDefined } from "../../test/assertions.js";
import { skillSpec } from "../../test/skill-drafts.js";
import { SkillManifestSchema } from "../types.js";
import { draftTaskGoal } from "./task-goal.js";

describe("draftTaskGoal", () => {
  it("carries the whole spec, its frontmatter parsing back to what was approved", () => {
    const spec = skillSpec({
      description: 'Reads: a "tide" table',
      triggers: ["cron"],
      schedule: "0 6 * * *",
    });
    const goal = draftTaskGoal(spec);

    expect(goal).toContain("skills/tide-times/");
    expect(goal).toContain(spec.behaviour);
    expect(goal).toContain("- `port` (text, optional): The port's name");
    expect(goal).toContain("- `high_water` (time, required): Next high water");
    expect(goal).toContain('- {"port":"Dover"} gives: The time of the next high water at Dover.');
    const frontmatter = expectDefined(goal.split("\n---\n")[1]?.replace(/\n---$/, ""), "yaml");
    expect(SkillManifestSchema.parse(parse(frontmatter))).toEqual(
      SkillManifestSchema.parse(spec.manifest),
    );
  });

  it("says when there are no fields", () => {
    expect(draftTaskGoal({ ...skillSpec(), inputs: [] })).toContain("`Input` model:\n- none");
  });
});
