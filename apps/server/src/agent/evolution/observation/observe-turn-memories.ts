/**
 * Observe one planned turn's memories: the body of one step
 * (design/observation.md → Memories by Turn). The row is the re-entry
 * guard: a `pending` turn is extracted and its facts stored before any is
 * retained, so a re-run of an `extracted` turn re-sends them without a model
 * call. Each move is its own use case: `holdTurn`, `skipEmptyTurn`,
 * `storeTurnExtraction`, `retainTurnMemories` and `recordTurnAttempt`.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import type { Transaction } from "../../../db/index.js";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import { isSameOrigin } from "../../memory-tags.js";
import {
  type AgentStore,
  bindsUnseenUserRule,
  type MemoryRule,
  type TurnMessage,
} from "../../store/index.js";
import type { ObservationStatusValue } from "../../store/schema.js";
import {
  type ExtractedMemory,
  extractTurnMemories,
  type MemoryExtractionDeps,
} from "../extract-memories.js";
import { classifyTurnFailure } from "./failure.js";
import { holdTurn } from "./hold-turn.js";
import { recordTurnAttempt } from "./record-turn-attempt.js";
import {
  type RetainTurnMemoriesArgs,
  type RetainTurnMemoriesDeps,
  type RetainUnavailable,
  retainTurnMemories,
} from "./retain-turn-memories.js";
import { skipEmptyTurn } from "./skip-empty-turn.js";
import type { ObserverStepError } from "./step-error.js";
import { storeTurnExtraction } from "./store-turn-extraction.js";
import type { StoredMemory } from "./turn-extraction.js";
import type { MemoryTurnOutcome } from "./turn-outcome.js";
import { quotes, renderContext, renderTurn } from "./turns.js";

export interface ObserveTurnMemoriesDeps extends MemoryExtractionDeps, RetainTurnMemoriesDeps {
  store: RetainTurnMemoriesDeps["store"] &
    Pick<
      AgentStore,
      | "findAnsweredCursorBefore"
      | "listTurnMessages"
      | "getMessageCreatedAt"
      | "transitionPendingTurn"
      | "recordTurnAttempt"
    >;
}

export interface ObserveTurnMemoriesArgs extends RetainTurnMemoriesArgs {
  /** The run extracting, recorded on the stored extraction. */
  runId: string;
}

/** The row as the step finds it, with what a `pending` turn needs. */
type Loaded =
  | { kind: "done"; status: ObservationStatusValue }
  | { kind: "extracted" }
  | {
      kind: "pending";
      attempts: number;
      rules: ReadonlyArray<MemoryRule>;
      /** The cursor of the turn answered before this one: the context, if of the same origin. */
      previous: string | undefined;
      rows: ReadonlyArray<TurnMessage>;
      saidAt: Date;
    };

/** A failure that isn't the turn's: the row stays as it is. */
type Unavailable =
  Extract<ObserverStepError, { kind: "extraction_unavailable" }> | RetainUnavailable;

export async function observeTurnMemories(
  deps: ObserveTurnMemoriesDeps,
  args: ObserveTurnMemoriesArgs,
): Promise<Result<MemoryTurnOutcome, Unavailable>> {
  const { store } = deps;
  const { fire, turn } = args;
  const loaded = await deps.runInTx(async (tx): Promise<Loaded> => {
    const row = await store.getTurnObservation(tx, turn.observationId);
    // The id came from this run's plan, and no code deletes the rows.
    if (row === undefined) throw new Error(`turn observation ${turn.observationId} is missing`);
    return match(row.status)
      .returnType<Promise<Loaded>>()
      .with("held", "held_extracted", "applied", "failed", "skipped", async (status) => ({
        kind: "done",
        status,
      }))
      .with("extracted", async () => ({ kind: "extracted" }))
      .with("pending", async () => {
        const rules = await store.getMemoryRules(tx, {
          profileIds: [fire.profileId],
          userId: fire.userId,
        });
        const before = await store.findAnsweredCursorBefore(
          tx,
          fire.conversationId,
          turn.firstMessageId,
        );
        const previous = await contextOf(store, tx, fire.conversationId, turn.cursor, before);
        const cursors = previous === undefined ? [turn.cursor] : [turn.cursor, previous];
        const rows = await store.listTurnMessages(tx, fire.conversationId, cursors);
        const saidAt = await store.getMessageCreatedAt(tx, turn.firstMessageId);
        return { kind: "pending", attempts: row.attempts, rules, previous, rows, saidAt };
      })
      .exhaustive();
  });
  return match(loaded)
    .returnType<Promise<Result<MemoryTurnOutcome, Unavailable>>>()
    .with({ kind: "done" }, async (done) => ok(done))
    .with({ kind: "extracted" }, () => retainTurnMemories(deps, args))
    .with({ kind: "pending" }, (pending) => observePending(deps, args, pending))
    .exhaustive();
}

/**
 * The turn before, where both hold the words of one known origin. Read beside
 * another class's words, a pronoun of this turn can stand for a detail of
 * theirs, which the fact would then state as this turn's.
 */
async function contextOf(
  store: Pick<AgentStore, "getTurnOrigins">,
  tx: Transaction,
  conversationId: string,
  cursor: string,
  before: string | undefined,
): Promise<string | undefined> {
  if (before === undefined) return undefined;
  const origins = await store.getTurnOrigins(tx, conversationId, [cursor, before]);
  const [own, other] = [origins.get(cursor), origins.get(before)];
  return own !== undefined && other !== undefined && isSameOrigin(own, other) ? before : undefined;
}

async function observePending(
  deps: ObserveTurnMemoriesDeps,
  args: ObserveTurnMemoriesArgs,
  loaded: Extract<Loaded, { kind: "pending" }>,
): Promise<Result<MemoryTurnOutcome, Unavailable>> {
  const { fire, turn } = args;
  const observationId = turn.observationId;
  if (bindsUnseenUserRule(loaded.rules, fire.seesUserRules)) {
    logger.info(
      { ...fire, observationId },
      "observer: turn's memories held — a user's memory rule binds a profile that can't see it",
    );
    return ok(await holdTurn(deps, { observationId }));
  }
  const rendered = renderTurn(loaded.rows, turn.cursor);
  // Nothing a fact could quote: no model call.
  if (rendered.transcript.trim() === "") return ok(await skipEmptyTurn(deps, { observationId }));

  const text = {
    turn: rendered.transcript,
    context: loaded.previous === undefined ? null : renderContext(loaded.rows, loaded.previous),
  };
  let extracted: ReadonlyArray<ExtractedMemory>;
  try {
    extracted = await extractTurnMemories(text, loaded.saidAt, loaded.rules, deps);
  } catch (error) {
    const failure = classifyTurnFailure(error);
    const attrs = { err: loggableError(error), conversationId: fire.conversationId, observationId };
    if (failure === null) {
      // Not the turn's doing: the step retries it, and the row stays as it is.
      logger.warn(attrs, "observer: memory extraction unavailable");
      return err({ kind: "extraction_unavailable" });
    }
    logger.warn(attrs, "observer: turn's memory extraction failed");
    return ok(
      await recordTurnAttempt(deps, {
        observationId,
        from: "pending",
        seen: loaded.attempts,
        failure,
      }),
    );
  }

  // Tool results and forwarded text count: facts come from tool output too.
  const items = extracted.filter((m) => quotes(m.evidence, rendered.transcript)).map(stored);
  const noEvidence = extracted.length - items.length;
  if (noEvidence > 0) {
    logger.info(
      { conversationId: fire.conversationId, observationId, droppedNoEvidence: noEvidence },
      "observer: dropped facts whose evidence the turn doesn't hold",
    );
  }
  const result = await storeTurnExtraction(deps, {
    observationId,
    extraction: {
      phase: "memories",
      runId: args.runId,
      profileId: fire.profileId,
      seesUserRules: fire.seesUserRules,
      items,
      dropped: { noEvidence },
    },
  });
  return match(result)
    .returnType<Promise<Result<MemoryTurnOutcome, Unavailable>>>()
    .with({ kind: "stale" }, async ({ status }) => ok({ kind: "taken", status }))
    .with({ kind: "stored" }, () => retainTurnMemories(deps, args))
    .exhaustive();
}

function stored(m: ExtractedMemory): StoredMemory {
  return {
    fact: m.fact,
    network: m.network,
    compartment: m.compartment,
    trust: m.trust,
    ...(m.context !== undefined && { context: m.context }),
    evidence: m.evidence,
  };
}
