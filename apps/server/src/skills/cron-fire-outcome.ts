/**
 * What one `skill-cron-fire` run ends in, and the failure its dispatch
 * activity throws for a retry to clear (`cron-fire.ts`). Pure: the workflow
 * parses it. Both reach workflow history, so they hold ids and enums; a
 * skip's text is on its tombstone and in the activity's log.
 */

import { z } from "zod";
import type { ScheduleFireSkipReason } from "../agent/store/index.js";
import type { SkillCronSkipReason } from "./store/index.js";

export type SkillCronFireResult =
  | { status: "completed"; runId: string; runStatus: "success" | "error" }
  /** Its tombstone's reason, or the fire's own. */
  | { status: "skipped"; reason: SkillCronSkipReason | ScheduleFireSkipReason };

/** The wasm package failures a retry may clear: the packages are fetched again. */
export const RETRYABLE_WASM_FAILURES = [
  "network_failed",
  "prefetch_failed",
  "publish_failed",
  "bundled_unreadable",
  "builtin_integrity",
] as const;
export type RetryableWasmFailure = (typeof RETRYABLE_WASM_FAILURES)[number];

/**
 * `wasm_packages_unavailable`: wasm packages the host could not fetch, verify
 * or publish, which the next attempt fetches again. After the last attempt the
 * fire is skipped, `failure` naming the last one's.
 */
export const SkillCronFireErrorSchema = z.object({
  kind: z.literal("wasm_packages_unavailable"),
  failure: z.enum(RETRYABLE_WASM_FAILURES),
});

export type SkillCronFireError = z.infer<typeof SkillCronFireErrorSchema>;

export const SKILL_CRON_FIRE_DISPOSITIONS = {
  wasm_packages_unavailable: "retryable",
} as const;
