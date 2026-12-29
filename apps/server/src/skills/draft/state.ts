import { z } from "zod";

const taskId = z.uuid();
/** When the park's card was posted; null while it is owed. */
const cardPostedAt = z.iso.datetime().nullable();

/** `taskId` is null while no task is admitted; `findings` is what the next one is told. */
const AuthoringSchema = z.strictObject({
  status: z.literal("authoring"),
  taskId: taskId.nullable(),
  findings: z.array(z.string()),
});
const RegisteringSchema = z.strictObject({ status: z.literal("registering"), taskId });

/** A draft's data by status (design/skill-drafts.md → Per-state data). */
export const SkillDraftStateSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("specifying"), cardPostedAt }),
  AuthoringSchema,
  RegisteringSchema,
  z.strictObject({
    status: z.literal("awaiting_approval"),
    taskId,
    deployId: z.uuid(),
    cardPostedAt,
  }),
  z.strictObject({
    status: z.literal("blocked"),
    /** The task the card speaks of; null when none is. */
    taskId: taskId.nullable(),
    /** What Retry restores; null where it can't help. */
    retry: z.discriminatedUnion("status", [AuthoringSchema, RegisteringSchema]).nullable(),
    cardPostedAt,
  }),
  z.strictObject({ status: z.literal("live"), taskId, deployId: z.uuid() }),
  z.strictObject({ status: z.literal("abandoned") }),
]);
export type SkillDraftState = z.infer<typeof SkillDraftStateSchema>;
