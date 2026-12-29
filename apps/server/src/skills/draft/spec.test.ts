import { describe, expect, it } from "vitest";
import { skillSpec } from "../../test/skill-drafts.js";
import { SkillSpecSchema } from "./spec.js";

const spec = skillSpec();

describe("SkillSpecSchema", () => {
  it("reads back what it wrote", () => {
    expect(SkillSpecSchema.parse(JSON.parse(JSON.stringify(spec)))).toEqual(
      JSON.parse(JSON.stringify(spec)),
    );
  });

  it("keeps text that only spells a NUL out", () => {
    const spelled = { ...spec, behaviour: "Strips \\u0000 from the page." };
    expect(SkillSpecSchema.parse(spelled).behaviour).toBe(spelled.behaviour);
  });

  it.each([
    [
      "inputs in the manifest",
      { ...spec, manifest: { ...spec.manifest, inputs: { type: "object" } } },
    ],
    ["outputs in the manifest", { ...spec, manifest: { ...spec.manifest, outputs: {} } }],
    ["no example", { ...spec, examples: [] }],
    ["two fields of one name", { ...spec, inputs: [...spec.inputs, ...spec.inputs] }],
    ["a NUL character, which jsonb refuses", { ...spec, behaviour: "a\u0000b" }],
    [
      "an example too long for a commit message",
      { ...spec, examples: [{ input: { page: "x".repeat(70_000) }, expected: "Nothing." }] },
    ],
    ["a key it doesn't know", { ...spec, effects: ["financial"] }],
    [
      "a schedule with a required input",
      {
        ...spec,
        manifest: { ...spec.manifest, schedule: "0 8 * * *" },
        inputs: spec.inputs.map((field) => ({ ...field, required: true })),
      },
    ],
  ])("refuses %s", (_, value) => {
    expect(SkillSpecSchema.safeParse(value).success).toBe(false);
  });

  it("takes a schedule whose inputs are all optional", () => {
    const manifest = { ...spec.manifest, schedule: "0 8 * * *" };
    expect(SkillSpecSchema.safeParse({ ...spec, manifest }).success).toBe(true);
  });
});
