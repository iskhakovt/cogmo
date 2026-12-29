import { stringify } from "yaml";
import type { SkillSpec } from "./spec.js";

type SpecField = SkillSpec["inputs"][number];

/** What a draft's coding task is told to write: the spec its owner approved. */
export function draftTaskGoal({
  manifest,
  behaviour,
  inputs,
  outputs,
  examples,
}: SkillSpec): string {
  return [
    `Write the Cogmo skill \`${manifest.name}\` in \`skills/${manifest.name}/\`. If the directory`,
    "is there already, it holds an earlier version of this work: continue from it.",
    "",
    "## What it does",
    behaviour,
    "",
    "## Input",
    "The fields of skill.py's `Input` model:",
    ...fieldLines(inputs),
    "",
    "## Output",
    "The fields of skill.py's `Output` model:",
    ...fieldLines(outputs),
    "",
    "## Examples",
    "Cover each in test_skill.py.",
    ...examples.map(({ input, expected }) => `- ${JSON.stringify(input)} gives: ${expected}`),
    "",
    "## Frontmatter",
    "SKILL.md's frontmatter is what the skill's owner approved. Copy it as it is: with any",
    "field added, dropped or changed the skill is refused (`spec_drift`). Only `inputs` and",
    "`outputs` may be added, and only when register asks for them. When the work can't be done",
    "within it, say so instead of widening it.",
    "",
    "---",
    stringify(manifest).trimEnd(),
    "---",
  ].join("\n");
}

function fieldLines(fields: readonly SpecField[]): string[] {
  if (fields.length === 0) return ["- none"];
  return fields.map(
    ({ name, type, description, required }) =>
      `- \`${name}\` (${type}, ${required ? "required" : "optional"}): ${description}`,
  );
}
