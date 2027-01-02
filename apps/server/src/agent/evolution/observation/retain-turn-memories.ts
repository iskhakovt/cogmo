/**
 * `extracted → applied | held_extracted`: retain a turn's stored facts, or hold
 * them while a rule binds the profile that extracted them (design/observation.md
 * → Memories by Turn).
 */

import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import type { Transactor } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import type { MemoryProvider, RetainBatchItem } from "../../../memory/provider.js";
import { loggableError } from "../../../util/loggable-error.js";
import { type MemoryOrigin, memoryLabels } from "../../memory-tags.js";
import { type AgentStore, bindsUnseenUserRule, type OpenTurn } from "../../store/index.js";
import type { ObservationStatusValue } from "../../store/schema.js";
import type { ObserverFire } from "../drain-pending-memories.js";
import { loadMemoryRuleBindings } from "../rule-access.js";
import type { ObserverStepError } from "./step-error.js";
import type { TurnExtraction } from "./turn-extraction.js";
import type { MemoryTurnOutcome } from "./turn-outcome.js";
import { turnOriginOf } from "./turns.js";

export interface RetainTurnMemoriesDeps {
  runInTx: Transactor;
  store: Pick<
    AgentStore,
    | "getTurnObservation"
    | "getMemoryRules"
    | "getProfile"
    | "listProfileClasses"
    | "getMessageCreatedAt"
    | "listTurnMessages"
    | "transitionExtractedTurn"
  >;
  memory: Pick<MemoryProvider, "retainBatch">;
}

export interface RetainTurnMemoriesArgs {
  turn: OpenTurn;
  fire: ObserverFire;
}

/** Hindsight unreachable, or refusing the batch after the adapter's retries: the row stays `extracted`. */
export type RetainUnavailable = Extract<ObserverStepError, { kind: "retain_unavailable" }>;

/** What the retain finds to do: nothing (another run moved the row), hold it, or retain it. */
type RetainRead =
  | { kind: "moved"; status: ObservationStatusValue }
  | { kind: "hold" }
  | { kind: "retain"; extraction: TurnExtraction; origin: MemoryOrigin; saidAt: Date };

export async function retainTurnMemories(
  deps: RetainTurnMemoriesDeps,
  args: RetainTurnMemoriesArgs,
): Promise<Result<MemoryTurnOutcome, RetainUnavailable>> {
  const { fire, turn } = args;
  const observationId = turn.observationId;
  const read = await deps.runInTx(async (tx): Promise<RetainRead> => {
    const row = await deps.store.getTurnObservation(tx, observationId);
    // The id came from this run's plan, and no code deletes the rows.
    if (row === undefined) throw new Error(`turn observation ${observationId} is missing`);
    // The caller read it `extracted` in this step: another run moved it since.
    if (row.status !== "extracted") return { kind: "moved", status: row.status };
    const { extraction } = row;
    // The extracting profile's rules, not the fire's: the prompt was its.
    const bindings = await loadMemoryRuleBindings(tx, deps.store, {
      profileIds: [extraction.profileId],
      userId: fire.userId,
    });
    const rules = bindings(extraction.profileId);
    // An extraction with no facts has nothing a rule could forbid.
    if (extraction.items.length > 0 && bindsUnseenUserRule(rules, extraction.seesUserRules)) {
      return { kind: "hold" };
    }
    const saidAt = await deps.store.getMessageCreatedAt(tx, turn.firstMessageId);
    const rows = await deps.store.listTurnMessages(tx, fire.conversationId, [turn.cursor]);
    return { kind: "retain", extraction, origin: turnOriginOf(rows, turn.cursor), saidAt };
  });
  return match(read)
    .returnType<Promise<Result<MemoryTurnOutcome, RetainUnavailable>>>()
    .with({ kind: "moved" }, async ({ status }) => ok({ kind: "taken", status }))
    .with({ kind: "hold" }, async () =>
      ok(
        await moveExtracted(deps, observationId, "held_extracted", () => ({
          kind: "held",
          extracted: true,
        })),
      ),
    )
    .with({ kind: "retain" }, (found) => retain(deps, args, found))
    .exhaustive();
}

/**
 * How long a retain may take before it reads as unavailable. The provider
 * bounds no request, and a hung one would otherwise run the step to its own
 * timeout, which counts against the turn.
 */
const RETAIN_DEADLINE_MS = 120_000;

/** `work`, or a rejection once `ms` have passed. The work itself is not stopped. */
async function beforeDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function retain(
  deps: RetainTurnMemoriesDeps,
  args: RetainTurnMemoriesArgs,
  { extraction, origin, saidAt }: Extract<RetainRead, { kind: "retain" }>,
): Promise<Result<MemoryTurnOutcome, RetainUnavailable>> {
  const { fire, turn } = args;
  const { items, dropped } = extraction;
  // Built before the call, so only the call's own throw reads as unavailable.
  const batch = retainItems(extraction, origin, turn.cursor, saidAt);
  if (batch.length > 0) {
    try {
      await beforeDeadline(deps.memory.retainBatch(fire.userId, batch), RETAIN_DEADLINE_MS);
    } catch (error) {
      logger.warn(
        {
          err: loggableError(error),
          conversationId: fire.conversationId,
          observationId: turn.observationId,
        },
        "observer: retain unavailable",
      );
      return err({ kind: "retain_unavailable" });
    }
  }
  return ok(
    await moveExtracted(deps, turn.observationId, "applied", () => ({
      kind: "applied",
      byNetwork: R.countBy(items, (m) => m.network),
      droppedNoEvidence: dropped.noEvidence,
    })),
  );
}

async function moveExtracted(
  deps: RetainTurnMemoriesDeps,
  id: string,
  to: "applied" | "held_extracted",
  moved: () => MemoryTurnOutcome,
): Promise<MemoryTurnOutcome> {
  const result = await deps.runInTx((tx) => deps.store.transitionExtractedTurn(tx, { id, to }));
  return match(result)
    .returnType<MemoryTurnOutcome>()
    .with({ kind: "transitioned" }, moved)
    .with({ kind: "stale" }, ({ status }) => ({ kind: "taken", status }))
    .exhaustive();
}

/**
 * Item `i` of a turn's extraction retains under `observer:turn:<cursor>:<i>`,
 * dated by the turn and labelled with its origin: it may be read long after it
 * was said, and under another profile.
 */
function retainItems(
  extraction: TurnExtraction,
  origin: MemoryOrigin,
  cursor: string,
  saidAt: Date,
): RetainBatchItem[] {
  return extraction.items.map((m, i) => ({
    content: m.fact,
    documentId: `observer:turn:${cursor}:${i}`,
    ...(m.context !== undefined && { context: m.context }),
    ...memoryLabels(m, origin),
    metadata: { source: "conversation" },
    timestamp: saidAt,
  }));
}
