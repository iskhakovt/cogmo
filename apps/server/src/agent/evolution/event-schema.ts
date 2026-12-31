/**
 * Zod schema for `evolution_events.payload` — the persisted shape of an
 * Observer fire's `ObserverResult` (status: "processed" only). Validated at
 * the store boundary via `jsonbZod`, so any shape drift between the Observer
 * and the read surface is caught at the column layer.
 *
 * Shape mirrors `ProcessedObserverResult` from `observer.ts` minus the
 * `status` / `conversationId` fields (status is implied by the row existing;
 * conversationId is a top-level column). `messageCount`, `profileId`, and
 * `durationMs` are added so the `/learned` digest and detail views don't
 * need to join back to `messages` / `conversations` to render "from profile
 * X, N messages, took Yms" headers.
 *
 * **Source of truth for the persisted shape lives here.** The runtime
 * interfaces in `extract-corrections.ts` / `extract-memories.ts` /
 * `consolidate-rules.ts` are the *runtime* shapes the Observer steps
 * produce; the schemas here are the *durable* shape. They happen to match
 * today, and the bidirectional `extends` assertions at the bottom of this
 * file fail at compile time if either side drifts. When divergence is
 * intentional (e.g. you don't want a new ExtractionResult field on disk),
 * loosen the schema explicitly and update the assertion rather than
 * silently relying on Zod's default-strip behaviour.
 */

import { z } from "zod";
import type { ConsolidationResult } from "./consolidate-rules.js";
import type { ExtractionResult } from "./extract-corrections.js";
import type { MemoryExtractionResult } from "./extract-memories.js";

export const EvolutionTriggerSchema = z.enum(["idle", "manual", "follow_up"]);
export type EvolutionTrigger = z.infer<typeof EvolutionTriggerSchema>;

/**
 * What a fire asked for after itself (design/observation.md → Follow-ups):
 * nothing; another fire at once, after a failure's delay, or once the daily
 * budget admits it; or nothing because its chain is spent.
 */
const FollowUpKindSchema = z.enum(["none", "immediate", "delayed", "daily_budget", "chain_budget"]);
export type FollowUpKind = z.infer<typeof FollowUpKindSchema>;

/** The parts of an Observer fire that fail independently of each other. */
export const ObserverPhaseSchema = z.enum(["corrections", "consolidation", "memories", "drain"]);
export type ObserverPhase = z.infer<typeof ObserverPhaseSchema>;

const ExtractionResultSchema = z.object({
  extracted: z.number().int().nonnegative(),
  reinforced: z.number().int().nonnegative(),
  contradictions: z.number().int().nonnegative(),
  /** Older rows omit it and read as 0. */
  retired: z.number().int().nonnegative().default(0),
  /** Older rows omit it and read as 0. */
  reset: z.number().int().nonnegative().default(0),
  promoted: z.number().int().nonnegative(),
  outOfScopeReinforcementsSkipped: z.number().int().nonnegative(),
  /** Older rows omit it and read as 0. */
  outOfScopeContradictionsSkipped: z.number().int().nonnegative().default(0),
  unknownRuleReinforcementsSkipped: z.number().int().nonnegative(),
  consolidationNeeded: z.boolean(),
});

const ConsolidationResultSchema = z.object({
  mergedGroups: z.number().int().nonnegative(),
  rulesRemoved: z.number().int().nonnegative(),
});

const MemoryExtractionResultSchema = z.object({
  /** Facts retained. */
  extracted: z.number().int().nonnegative(),
  byNetwork: z.record(z.string(), z.number().int().nonnegative()),
  /** Turns held for a user's memory rule the profile can't see; 1 on a transcript-era row whose extraction was skipped. Older rows omit it and read as 0. */
  skippedForUnseenRules: z.number().int().nonnegative().default(0),
});

const DrainResultSchema = z.object({
  drained: z.number().int().nonnegative(),
  byNetwork: z.record(z.string(), z.number().int().nonnegative()),
  /** Older rows omit it and read as 0. */
  withheld: z.number().int().nonnegative().default(0),
  /** Older rows omit it and read as 0. */
  deferredToFirstParty: z.number().int().nonnegative().default(0),
  /** Rows whose classification failed, left pending. Older rows omit it and read as 0. */
  unclassified: z.number().int().nonnegative().default(0),
});

const TurnCountsSchema = z.object({
  /** Turns still to read when the fire ended; null when they couldn't be listed. */
  remaining: z.number().int().nonnegative().nullable(),
  /** Turns that may have cost the fire an extraction call: what the daily budget sums. */
  modelCalls: z.number().int().nonnegative(),
});
export type TurnCounts = z.infer<typeof TurnCountsSchema>;

/** Both turn phases' counts. */
const FireTurnsSchema = z.object({ corrections: TurnCountsSchema, memories: TurnCountsSchema });
export type FireTurns = z.infer<typeof FireTurnsSchema>;

/**
 * The turns a fire left to read: each is read once per phase, so the phase
 * that is further behind. A lower bound where the two are behind on different
 * turns, as when only memories has a scheduled turn left. Null when either couldn't list them.
 */
export function turnsLeft(turns: FireTurns): number | null {
  const { corrections, memories } = turns;
  if (corrections.remaining === null || memories.remaining === null) return null;
  return Math.max(corrections.remaining, memories.remaining);
}

export const EvolutionEventPayloadSchema = z.object({
  corrections: ExtractionResultSchema,
  consolidation: ConsolidationResultSchema.nullable(),
  memories: MemoryExtractionResultSchema,
  drained: DrainResultSchema,
  /** The conversation's message count when the fire recorded its row. */
  messageCount: z.number().int().nonnegative(),
  profileId: z.string().uuid(),
  /**
   * Wall-clock duration of the Observer fire, milliseconds. Stamped by
   * `runObserver` at the end of the fire so the digest detail view can
   * surface "took Ns" to the operator. Optional because pre-feature rows
   * (none today — fresh table) or future divergence would otherwise force
   * a backfill.
   */
  durationMs: z.number().int().nonnegative().optional(),
  /** Phases that failed after their step retries, in run order; their counts above are the empty fallback, or for a turn phase (`corrections`, `memories`) the turns it finished before the failure. Absent on older rows: unknown, not `[]`. */
  failedPhases: z.array(ObserverPhaseSchema).optional(),
  /** Absent on older rows, which the daily budget counts as no calls. */
  turns: FireTurnsSchema.optional(),
  /** Absent on older rows. */
  followUp: FollowUpKindSchema.optional(),
});
export type EvolutionEventPayload = z.infer<typeof EvolutionEventPayloadSchema>;

// --- Type-level cross-checks ---
//
// Catch silent shape drift between the runtime Result types in the Observer
// steps and the persisted Zod schema above. Zod's `z.object()` strips
// unknown keys on parse, so a new field on `ExtractionResult` would be
// dropped on write with no runtime error and no compile error. The
// bidirectional assertions below fail at compile time in that case — pick
// one direction to fix (extend the schema, or document the deliberate
// omission and `Omit<>` it from the runtime side here).

type _CorrectionsForward =
  ExtractionResult extends z.infer<typeof ExtractionResultSchema> ? true : never;
type _CorrectionsBackward =
  z.infer<typeof ExtractionResultSchema> extends ExtractionResult ? true : never;
const _correctionsForward: _CorrectionsForward = true;
const _correctionsBackward: _CorrectionsBackward = true;

type _ConsolidationForward =
  ConsolidationResult extends z.infer<typeof ConsolidationResultSchema> ? true : never;
type _ConsolidationBackward =
  z.infer<typeof ConsolidationResultSchema> extends ConsolidationResult ? true : never;
const _consolidationForward: _ConsolidationForward = true;
const _consolidationBackward: _ConsolidationBackward = true;

type _MemoriesForward =
  MemoryExtractionResult extends z.infer<typeof MemoryExtractionResultSchema> ? true : never;
type _MemoriesBackward =
  z.infer<typeof MemoryExtractionResultSchema> extends MemoryExtractionResult ? true : never;
const _memoriesForward: _MemoriesForward = true;
const _memoriesBackward: _MemoriesBackward = true;

// Suppress unused-var warnings for the assertion variables — their entire
// purpose is the compile-time type check; runtime references would be
// redundant. Listing each instead of `// biome-ignore` keeps the intent
// visible to readers.
void _correctionsForward;
void _correctionsBackward;
void _consolidationForward;
void _consolidationBackward;
void _memoriesForward;
void _memoriesBackward;
