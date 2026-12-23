/**
 * The domain keys a turn activity's attempt lines carry
 * (design/turn-workflow.md → Operability): ids, positions and counts the
 * activity's argument holds, and the row lease its binding computes. The
 * worker's attempt log keeps each key only when its value has the key's type.
 */

import { z } from "zod";
import type { AttemptKeyExtractor, AttemptKeys } from "../../temporal/attempt-log.js";
import { UuidSchema } from "../../util/uuid.js";

type ArgumentKey = Exclude<keyof AttemptKeys, "lease">;

const Count = z.int().nonnegative();

/**
 * The keys only, so a read of the argument touches nothing else in it: a
 * payload such as a delivery's reply can be large.
 */
const PickedSchema = z.object({
  turnId: z.unknown().optional(),
  conversationId: z.unknown().optional(),
  generation: z.unknown().optional(),
  iteration: z.unknown().optional(),
  position: z.unknown().optional(),
});

/**
 * Each turn activity with the keys its argument carries (design/turn-workflow.md
 * → Activities). `routeWake`'s wake names only its conversation: a settlement
 * wake's `turnId` is the settled turn's, not the one the attempt concerns.
 */
const TURN_ACTIVITY_KEYS = new Map<string, ReadonlySet<ArgumentKey>>(
  Object.entries({
    routeWake: ["conversationId"],
    admitTurn: ["conversationId"],
    notifyInCooldown: ["conversationId", "turnId"],
    notifyPaused: ["conversationId", "turnId"],
    notifyTurnFailure: ["conversationId", "turnId"],
    prepareTurn: ["turnId"],
    prepareStageTurn: ["turnId", "generation"],
    llmIteration: ["turnId", "iteration", "generation"],
    toolCall: ["turnId", "iteration", "position", "generation"],
    completeIteration: ["turnId", "iteration", "generation"],
    degradedReply: ["turnId", "generation"],
    finishStream: ["turnId"],
    resolveReplyTargets: ["turnId"],
    persistTurn: ["turnId"],
    deliverToSession: ["conversationId", "turnId"],
    failDelivery: ["conversationId", "turnId"],
    announceReply: ["turnId"],
    loadTurnFlags: ["turnId"],
    pauseTurn: ["turnId", "generation"],
    resumeTurn: ["turnId", "generation"],
    failTurnAndArm: ["conversationId"],
    interruptTurn: ["conversationId", "turnId", "generation"],
    reportTurnFailure: ["conversationId"],
    abandonTurn: ["conversationId", "turnId"],
    rewakeSettlement: ["conversationId", "turnId"],
  } satisfies Record<string, ReadonlyArray<ArgumentKey>>).map(([type, keys]) => [
    type,
    new Set(keys),
  ]),
);

/** The activities whose binding computes a row lease, `10 × generation + attempt` (→ Units). */
const LEASED: ReadonlySet<string> = new Set([
  "llmIteration",
  "toolCall",
  "completeIteration",
  "degradedReply",
]);

/**
 * `interruptTurn`'s lease, `10 × generation + 9`: above every attempt's lease
 * of its generation, whatever its own attempt (→ Units).
 */
const INTERRUPT_LEASE_ATTEMPT = 9;

/**
 * A turn activity's keys from its argument: those its entry above names, each
 * only when the argument holds it with its key's type, and `lease` for a leased
 * activity or `interruptTurn` whose argument holds `generation`. Every other
 * activity type, and an argument it can't read, gets `{}`. Synchronous and
 * total: it never throws and leaves its input unchanged. The worker's
 * `attemptKeys`, passed at boot.
 */
export function turnAttemptKeys(attempt: Parameters<AttemptKeyExtractor>[0]): AttemptKeys {
  try {
    return keysOf(attempt);
  } catch {
    return {};
  }
}

function keysOf({ activityType, attempt, args }: Parameters<AttemptKeyExtractor>[0]): AttemptKeys {
  const names = TURN_ACTIVITY_KEYS.get(activityType);
  if (names === undefined) return {};
  const picked = PickedSchema.safeParse(args[0]);
  if (!picked.success) return {};
  const own = (name: ArgumentKey): unknown => (names.has(name) ? picked.data[name] : undefined);
  const turnId = typed(UuidSchema, own("turnId"));
  const conversationId = typed(UuidSchema, own("conversationId"));
  const generation = typed(Count, own("generation"));
  const iteration = typed(Count, own("iteration"));
  const position = typed(Count, own("position"));
  const lease = leaseKey(activityType, generation, attempt);
  return {
    ...(turnId !== undefined && { turnId }),
    ...(conversationId !== undefined && { conversationId }),
    ...(generation !== undefined && { generation }),
    ...(iteration !== undefined && { iteration }),
    ...(position !== undefined && { position }),
    ...(lease !== undefined && { lease }),
  };
}

/** The row lease the activity's binding computes, or none for an activity that takes no lease. */
function leaseKey(
  activityType: string,
  generation: number | undefined,
  attempt: number,
): number | undefined {
  if (LEASED.has(activityType)) return leaseOf(generation, attempt);
  if (activityType === "interruptTurn") return leaseOf(generation, INTERRUPT_LEASE_ATTEMPT);
  return undefined;
}

/** `value` when it has `schema`'s type. */
function typed<T>(schema: z.ZodType<T>, value: unknown): T | undefined {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** `10 × generation + attempt`, or none when either is missing or the sum isn't a safe integer. */
function leaseOf(generation: number | undefined, attempt: number): number | undefined {
  if (generation === undefined || !Number.isSafeInteger(attempt) || attempt < 1) return undefined;
  const lease = 10 * generation + attempt;
  return Number.isSafeInteger(lease) ? lease : undefined;
}
