import { ok } from "neverthrow";
import { match } from "ts-pattern";
import { z } from "zod";
import { formatCronValidationError } from "../../agent/scheduling/tools.js";
import { defineTool, reject, type ToolSpec } from "../../agent/tools.js";
import type { DraftSkillRefusal } from "../skills-service.js";
import { SkillEffectsSchema } from "../types.js";
import type { RequestDraftOutcome } from "./request-draft.js";
import { SkillSpecSchema } from "./spec.js";

const FieldsInput = z.array(
  z.strictObject({
    name: z.string().describe("A Python identifier."),
    type: z.string().describe("In plain words, as in 'text' or 'list of dates'."),
    description: z.string(),
    required: z.boolean(),
  }),
);

/**
 * The shape the model fills in. `SkillSpecSchema` is what a call must satisfy:
 * its patterns would cost every turn some thousand tokens, and its transform
 * has no JSON Schema.
 */
const DraftSkillInput = z.strictObject({
  manifest: z.strictObject({
    name: z
      .string()
      .describe("The tool's name: lowercase letters, digits, '-' and '_', starting with a letter."),
    description: z
      .string()
      .describe("What the skill does and when to use it, 10 to 500 characters."),
    tier: z
      .enum(["wasm", "container"])
      .describe(
        "'wasm' unless it needs a package with native code Pyodide lacks, a subprocess or files.",
      ),
    schedule: z
      .string()
      .optional()
      .describe(
        "Only to run by itself, each run's result sent to the user: a five-field cron expression in the user's timezone.",
      ),
    effects: SkillEffectsSchema.describe("Everything it does beyond computing its answer."),
    network: z
      .strictObject({
        allow: z
          .array(z.string())
          .describe("Every host it reaches, as 'api.example.com' or '*.example.com'."),
      })
      .optional(),
    secrets: z
      .array(
        z.strictObject({
          name: z.string().describe("The name the user stores it under."),
          binding: z
            .strictObject({
              destination: z
                .string()
                .describe("The one place it is sent, as 'https://api.example.com/v1/*'."),
              location: z.enum(["header", "query", "path"]),
              header: z
                .string()
                .optional()
                .describe("For a header, as 'Authorization: Bearer {{value}}'."),
              query: z.string().optional().describe("For a query, the parameter's name."),
              path: z.string().optional().describe("For a path, as '/bot{{value}}/*'."),
            })
            .optional()
            .describe(
              "Give it whenever the value goes to one destination: where the deployment runs the egress proxy, the skill's code then never sees it.",
            ),
        }),
      )
      .optional(),
    dependencies: z
      .array(z.string())
      .optional()
      .describe("Python packages, each pinned as 'name==version'."),
    resources: z
      .strictObject({
        memory_mb: z.number().optional(),
        wall_clock_s: z.number().optional(),
      })
      .optional()
      .describe("Only where the defaults would not do."),
  }),
  behaviour: z
    .string()
    .describe("What the skill does, step by step, with what it does when something is missing."),
  inputs: FieldsInput.describe("What it is called with; none required if it has a schedule."),
  outputs: FieldsInput,
  examples: z
    .array(
      z.strictObject({
        input: z.record(z.string(), z.unknown()),
        expected: z.string().describe("What should come out, in prose."),
      }),
    )
    .describe("One to five."),
});

export const draftSkillTool: ToolSpec = defineTool({
  name: "draft_skill",
  description:
    "Ask the user to approve a new skill, or a changed plan for one they haven't approved yet " +
    "(the same name again). Cogmo shows them the plan with everything the skill may touch; once " +
    "they approve it, it is written, checked and shown to them again before it goes live. Settle " +
    "what is unclear with the user first. For new skills only, not to change one that is live.",
  // Retry safe: the call's key recovers the draft it opened or revised.
  retry: "safe",
  requires: "user_turn",
  schema: DraftSkillInput,
  handler: async (input, service, ctx) => {
    if (!service.skills) return reject("Skills are unavailable in this deployment.");
    if (ctx === undefined) return reject("draft_skill runs only within a turn.");
    const spec = SkillSpecSchema.safeParse(input);
    if (!spec.success) return reject(spec.error.message);
    const { name } = spec.data.manifest;
    ctx.signal.throwIfAborted();
    const requested = await service.skills.draft({
      spec: spec.data,
      turnId: ctx.turnId,
      idempotencyKey: `draft_skill:${ctx.idempotencyKey}`,
    });
    return requested.match(
      ({ kind }) => ok(describeOutcome(name, kind)),
      (refusal) => reject(describeRefusal(name, refusal)),
    );
  },
});

const AFTER_CARD =
  "Nothing is written before they approve. Cogmo posts every later step there by itself: don't " +
  "start a coding task for it, and don't repeat the plan. If they want it different, call " +
  "draft_skill again with the whole changed plan.";

function describeOutcome(name: string, kind: RequestDraftOutcome["kind"]): string {
  return match(kind)
    .with(
      "opened",
      () =>
        `The user is about to receive a card here with the plan for '${name}', to approve or ` +
        `abandon. ${AFTER_CARD}`,
    )
    .with(
      "revised",
      () =>
        `The user is about to receive a new card with the changed plan for '${name}', in the chat ` +
        `the skill was first asked for in. ${AFTER_CARD}`,
    )
    .with(
      "recovered",
      () =>
        `This plan for '${name}' was already recorded, and may have moved on since. The user sees ` +
        "where it is with `/skills`.",
    )
    .exhaustive();
}

function describeRefusal(name: string, refusal: DraftSkillRefusal): string {
  return match(refusal)
    .with(
      { kind: "not_owner" },
      () =>
        "Only the owner of this Cogmo can ask for a skill, and this conversation is not theirs.",
    )
    .with(
      { kind: "channel_identity_shared" },
      () =>
        "A skill can't be asked for here: only a private Telegram chat shows Cogmo that the " +
        "message is the owner's. Tell the user to ask there.",
    )
    .with(
      { kind: "private_profile" },
      () =>
        "This profile is private, and a skill is offered in every profile. Tell the user to ask " +
        "for it in another one.",
    )
    .with(
      { kind: "name_reserved" },
      () => `'${name}' is a name Cogmo keeps for its own tools. Pick another.`,
    )
    .with(
      { kind: "schedule_invalid" },
      ({ reason }) => `The schedule can't be used: ${formatCronValidationError(reason)}`,
    )
    .with(
      { kind: "permissions_too_long" },
      ({ length, max }) =>
        `The hosts, secrets and packages take ${length} characters, and the card must show them ` +
        `whole in ${max}. Ask for fewer, or make two skills.`,
    )
    .with(
      { kind: "sandbox_unconfigured" },
      () => "Cogmo has no sandbox to write a skill in: the operator has to set one up first.",
    )
    .with(
      { kind: "skills_repo_unconfigured" },
      () => "Cogmo's skills repo isn't set up as a coding repo, so nothing can write a skill.",
    )
    .with(
      { kind: "skill_exists" },
      () =>
        `A skill named '${name}' has been live before. To change it, use delegate_coding on the ` +
        "'skills' repo; for another skill, pick another name.",
    )
    .with(
      { kind: "pending_deploy" },
      () =>
        `A version of '${name}' already waits for the user's approval. They approve or deny it first.`,
    )
    .with(
      { kind: "draft_open", status: "awaiting_approval" },
      () =>
        `'${name}' is written and waits for the user's approval. To change it, they deny it first; ` +
        "then call draft_skill again.",
    )
    .with(
      { kind: "draft_open" },
      ({ status }) =>
        `'${name}' is already being made (${status}), so its plan can't change now. The user can ` +
        `stop it with \`/skills abandon ${name}\` and ask again.`,
    )
    .with(
      { kind: "task_unsettled" },
      () =>
        `'${name}' stopped on an error while it was being written. The user taps Retry or Abandon ` +
        "on its card first.",
    )
    .exhaustive();
}
