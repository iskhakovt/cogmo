/**
 * The failures an Observer step returns as values, and how each leaves its
 * activity (design/observation.md → Steps). Pure: the workflow parses them.
 */

import { z } from "zod";

/**
 * - `extraction_unavailable`: a turn's extraction, or the provider or
 *   compartments it loads, failed for a reason that isn't the turn's.
 * - `retain_unavailable`: Hindsight refused or missed a turn's retain.
 * - `config`: the model doesn't resolve (no routing row, a missing secret).
 */
export const ObserverStepErrorSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("extraction_unavailable") }),
  z.object({ kind: z.literal("retain_unavailable") }),
  z.object({ kind: z.literal("config") }),
]);

export type ObserverStepError = z.infer<typeof ObserverStepErrorSchema>;

/** A retry may find the provider or Hindsight back; a model that doesn't resolve won't. */
export const OBSERVER_STEP_DISPOSITIONS = {
  extraction_unavailable: "retryable",
  retain_unavailable: "retryable",
  config: "non_retryable",
} as const;
