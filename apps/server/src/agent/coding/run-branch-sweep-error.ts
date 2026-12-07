/**
 * Why a run-branch sweep's plan or delete fails, shared by its activities and
 * its workflow, so the workflow sandbox imports only Zod from here.
 */

import { z } from "zod";

export const RunBranchSweepErrorSchema = z.discriminatedUnion("kind", [
  /** The repo's GitHub identity is missing or unreadable: no retry can succeed. */
  z.object({ kind: z.literal("identity_unavailable"), detail: z.string() }),
  /** A 4xx GitHub won't answer differently on retry: a bad token, no access. */
  z.object({ kind: z.literal("github_rejected"), status: z.number().int(), detail: z.string() }),
  /** A network failure, a 5xx or a rate limit, retried with backoff. */
  z.object({ kind: z.literal("github_unavailable"), detail: z.string() }),
]);

export type RunBranchSweepError = z.infer<typeof RunBranchSweepErrorSchema>;
