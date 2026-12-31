/**
 * How a boundary hold was resolved: by a button, `/resume <alias>`, `/new`, the
 * waiter's timeout, or its adapter when the prompt's buttons couldn't be shown.
 */
export const boundaryResolvedReason = [
  "user_resume",
  "user_resume_target",
  "user_fresh",
  "user_command",
  "waiter_timeout",
  "prompt_failed",
] as const;

export type BoundaryResolvedReason = (typeof boundaryResolvedReason)[number];
