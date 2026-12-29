import { z } from "zod";
import { withoutNul } from "../../util/without-nul.js";
import { SkillInvocationInputsSchema, SkillManifestSchema } from "../types.js";

/** One field of a skill's input or output, as the spec card lists it. */
const SpecFieldSchema = z.strictObject({
  name: z
    .string()
    .max(64)
    .regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "must be a Python identifier"),
  type: z.string().min(1).max(100).describe("In plain words, as in 'text' or 'list of dates'."),
  description: z.string().min(1).max(500),
  required: z.boolean(),
});

const SpecFieldsSchema = z
  .array(SpecFieldSchema)
  .max(20)
  .refine((fields) => new Set(fields.map((f) => f.name)).size === fields.length, {
    message: "each field has a name of its own",
  });

/** The task's goal holds the spec and is its commit's message, one argument to git: Linux takes 128 KiB. */
const SPEC_MAX_BYTES = 64 * 1024;

/**
 * What the owner approves before any code is written, and the author works
 * from (design/skill-drafts.md → The spec). `manifest` is the whole
 * frontmatter: register refuses a commit whose own differs.
 */
export const SkillSpecSchema = z
  .strictObject({
    manifest: SkillManifestSchema.refine(
      (manifest) => manifest.inputs === undefined && manifest.outputs === undefined,
      "declares no inputs or outputs: list them in the spec's own, and skill.py's models define them",
    ),
    behaviour: z.string().min(1).max(8_000).describe("What the skill does, step by step."),
    inputs: SpecFieldsSchema,
    outputs: SpecFieldsSchema,
    examples: z
      .array(
        z.strictObject({
          input: z.record(z.string(), SkillInvocationInputsSchema),
          expected: z.string().min(1).max(2_000).describe("What should come out, in prose."),
        }),
      )
      .min(1)
      .max(5),
  })
  .refine((spec) => withoutNul(spec).unwrapOr(null) === spec, "holds a NUL character")
  .refine((spec) => Buffer.byteLength(JSON.stringify(spec)) <= SPEC_MAX_BYTES, {
    message: "is too long: 64 KB at most, examples included",
  })
  .refine((spec) => spec.manifest.schedule === undefined || spec.inputs.every((f) => !f.required), {
    path: ["inputs"],
    message: "a scheduled run is given no input, so none can be required",
  });
export type SkillSpec = z.infer<typeof SkillSpecSchema>;
