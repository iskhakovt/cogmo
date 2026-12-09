/**
 * What one `skill-cron-fire` run ends in, and the failure its dispatch
 * activity throws for a retry to clear (`cron-fire.ts`). Pure: the workflow
 * parses it.
 */

import { z } from "zod";

/**
 * Why a fire skipped. `handler_failed`: its dispatch activity failed after
 * its retries, which the workflow records before it fails.
 */
export const SkillCronSkipReasonSchema = z.enum([
  "skill_not_found",
  "not_scheduled",
  "skill_disabled",
  "invalid_inputs",
  "sandbox_unavailable",
  "wasm_packages_unavailable",
  "handler_failed",
]);

export type SkillCronSkipReason = z.infer<typeof SkillCronSkipReasonSchema>;

export type SkillCronFireResult =
  | { status: "completed"; runId: string; runStatus: "success" | "error" }
  | { status: "skipped"; reason: SkillCronSkipReason; detail?: string };

/**
 * `wasm_packages_unavailable`: wasm packages the host could not fetch, verify
 * or publish, which the next attempt fetches again. After the last attempt the
 * fire is skipped with `detail`.
 */
export const SkillCronFireErrorSchema = z.object({
  kind: z.literal("wasm_packages_unavailable"),
  detail: z.string(),
});

export type SkillCronFireError = z.infer<typeof SkillCronFireErrorSchema>;

export const SKILL_CRON_FIRE_DISPOSITIONS = {
  wasm_packages_unavailable: "retryable",
} as const;
