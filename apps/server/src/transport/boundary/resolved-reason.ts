/** How a boundary hold was resolved: by a button, `/resume <alias>`, `/new`, or the waiter's timeout. */
export const boundaryResolvedReason = [
  "user_resume",
  "user_resume_target",
  "user_fresh",
  "user_command",
  "waiter_timeout",
] as const;

export type BoundaryResolvedReason = (typeof boundaryResolvedReason)[number];
