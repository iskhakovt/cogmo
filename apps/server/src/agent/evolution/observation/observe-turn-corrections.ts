/**
 * Observe one pending turn's corrections: the body of one step
 * (design/observation.md → Corrections by Turn). The row is the re-entry guard: a
 * re-run after the apply committed finds it `applied` and calls no model.
 * Each move out of `pending` is its own use case: `applyTurnCorrections`,
 * `skipEmptyTurn` and `recordTurnAttempt`.
 */

import { err, ok, type Result } from "neverthrow";
import { match } from "ts-pattern";
import { logger } from "../../../logger.js";
import { loggableError } from "../../../util/loggable-error.js";
import type { AgentStore, OpenTurn, SpokenMessage } from "../../store/index.js";
import {
  type ApplyCorrectionsStore,
  type ExtractionDeps,
  type ExtractionScope,
  extractTurnCorrections,
  type TurnCorrections,
} from "../extract-corrections.js";
import { applyTurnCorrections } from "./apply-turn-corrections.js";
import { classifyTurnFailure } from "./failure.js";
import { recordTurnAttempt } from "./record-turn-attempt.js";
import { skipEmptyTurn } from "./skip-empty-turn.js";
import type { ObserverStepError } from "./step-error.js";
import type { TurnOutcome } from "./turn-outcome.js";
import { quotes, renderContext, renderTurn, sharesOrigin, turnOriginOf } from "./turns.js";

export interface ObserveTurnDeps extends Omit<ExtractionDeps, "store"> {
  store: ExtractionDeps["store"] &
    ApplyCorrectionsStore &
    Pick<
      AgentStore,
      | "getTurnObservation"
      | "findAnsweredCursorBefore"
      | "listTurnMessages"
      | "getMessageCreatedAt"
      | "transitionPendingTurn"
      | "recordTurnAttempt"
    >;
}

export interface ObserveTurnArgs {
  conversationId: string;
  turn: OpenTurn;
  scope: ExtractionScope;
  activeChannelTypes: ReadonlyArray<string>;
}

/** A pending turn's rows, read with the count its attempt is guarded on. */
interface LoadedTurn {
  kind: "loaded";
  attempts: number;
  /** The cursor of the turn answered before this one: the context. */
  previous: string | undefined;
  rows: ReadonlyArray<SpokenMessage>;
  saidAt: Date;
}

/** An extraction that failed for a reason that isn't the turn's: the row stays as it is. */
type ExtractionUnavailable = Extract<ObserverStepError, { kind: "extraction_unavailable" }>;

export async function observeTurnCorrections(
  deps: ObserveTurnDeps,
  args: ObserveTurnArgs,
): Promise<Result<TurnOutcome, ExtractionUnavailable>> {
  const { store } = deps;
  const { conversationId, turn } = args;
  const loaded = await deps.runInTx(async (tx) => {
    const row = await store.getTurnObservation(tx, turn.observationId);
    // The id came from this run's plan, and no code deletes the rows.
    if (row === undefined) throw new Error(`turn observation ${turn.observationId} is missing`);
    return (
      match(row.status)
        .returnType<Promise<LoadedTurn | Extract<TurnOutcome, { kind: "done" }>>>()
        // A corrections row is never held or extracted; the statuses are the memories phase's.
        .with(
          "applied",
          "failed",
          "skipped",
          "held",
          "held_extracted",
          "extracted",
          async (status) => ({ kind: "done", status }),
        )
        .with("pending", async () => {
          const previous = await store.findAnsweredCursorBefore(
            tx,
            conversationId,
            turn.firstMessageId,
          );
          const cursors = previous === undefined ? [turn.cursor] : [turn.cursor, previous];
          const rows = await store.listTurnMessages(tx, conversationId, cursors);
          const saidAt = await store.getMessageCreatedAt(tx, turn.firstMessageId);
          return { kind: "loaded", attempts: row.attempts, previous, rows, saidAt };
        })
        .exhaustive()
    );
  });
  return match(loaded)
    .returnType<Promise<Result<TurnOutcome, ExtractionUnavailable>>>()
    .with({ kind: "done" }, async (done) => ok(done))
    .with({ kind: "loaded" }, (pending) => observeLoaded(deps, args, pending))
    .exhaustive();
}

async function observeLoaded(
  deps: ObserveTurnDeps,
  args: ObserveTurnArgs,
  loaded: LoadedTurn,
): Promise<Result<TurnOutcome, ExtractionUnavailable>> {
  const { conversationId, turn } = args;
  const observationId = turn.observationId;
  const rendered = renderTurn(loaded.rows, turn.cursor);
  // Nothing a correction could quote: no model call.
  if (rendered.userText === "") return ok(await skipEmptyTurn(deps, { observationId }));

  const text = {
    turn: rendered.transcript,
    context: sharesOrigin(loaded.rows, turn.cursor, loaded.previous)
      ? renderContext(loaded.rows, loaded.previous)
      : null,
  };
  const scope = { ...args.scope, origin: turnOriginOf(loaded.rows, turn.cursor) };
  let corrections: TurnCorrections;
  try {
    corrections = await extractTurnCorrections(text, scope, args.activeChannelTypes, deps);
  } catch (error) {
    const failure = classifyTurnFailure(error);
    if (failure === null) {
      // Not the turn's doing: the step retries it, and the row stays as it is.
      logger.warn(
        { err: loggableError(error), conversationId, observationId },
        "observer: extraction unavailable",
      );
      return err({ kind: "extraction_unavailable" });
    }
    logger.warn(
      { err: loggableError(error), conversationId, observationId },
      "observer: turn's extraction failed",
    );
    return ok(
      await recordTurnAttempt(deps, {
        observationId,
        from: "pending",
        seen: loaded.attempts,
        failure,
      }),
    );
  }

  const evidenced = corrections.items.filter((c) => quotes(c.evidence, rendered.userText));
  const droppedNoEvidence = corrections.items.length - evidenced.length;
  if (droppedNoEvidence > 0) {
    logger.info(
      { conversationId, observationId, droppedNoEvidence },
      "observer: dropped corrections whose evidence the turn's user text doesn't hold",
    );
  }
  return ok(
    await applyTurnCorrections(deps, {
      observationId,
      firstMessageId: turn.firstMessageId,
      saidAt: loaded.saidAt,
      corrections: { items: evidenced, rulesByLabel: corrections.rulesByLabel },
      droppedNoEvidence,
      scope,
      activeChannelTypes: args.activeChannelTypes,
    }),
  );
}
