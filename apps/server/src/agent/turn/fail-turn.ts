/**
 * Fail (design/turn-workflow.md → Turn, `turns`: what slice 6 adds): the
 * execution key's open turn `failed` with its kind, in one transaction
 * behind the conversation write, which also writes everything the exit owes:
 *
 * - a chat turn's rows back to `pending`, the turn's open iterations `failed`
 *   and its `started` tool calls `settled` `unknown` (`closeFailedTurnRows`);
 * - for an arming kind on a chat turn, the keyed cooldown write, and for a
 *   streak's first failure the owed `conversation/cooldown/lapse-armed`;
 * - the owed settlement `inbound/ready` whenever the store set the turn's
 *   `settlement_wake` `owed`: rows were deferred to it, or it was abandoned;
 * - for a pipeline turn, its stage's run `failed` (`failStageTurn`).
 *
 * The transaction opens with `lock_timeout` and `statement_timeout`, so an
 * attempt waiting on the conversation row's lock ends and retries. Every
 * outcome is a value; only a database error or a bug throws. The epoch is the
 * database's `now()`. Its cases, in order:
 *
 * - The cooldown blob holds this write's key: the arming write committed
 *   before, and returns the recorded blob, writing nothing.
 * - The blob lists the key among the writes it absorbed since: a late attempt
 *   of a write already applied, which writes nothing (`superseded`).
 * - No turn holds the execution key: nothing is written (`no_turn`).
 * - The key's turn is terminal: nothing is written (`settled`), except that a
 *   turn failed with this write's kind, which arms nothing, is this write's
 *   own commit replayed (`failed`, its `stageRun` read back from the run).
 * - The key's turn is open: it fails, `armed` or `failed` by the kind; a
 *   pipeline turn, whatever the kind, `failed`.
 *
 * Two Fails at once (the workflow's and a lane report's, or a timed-out
 * attempt beside its retry) serialise on the conversation write: the later
 * one's snapshot predates the earlier one's commit, so its own conversation
 * write fails `40001` and the transactor's retry reads the committed turn and
 * blob. The turn's transition is a conditional UPDATE on `status = 'open'`,
 * the cooldown write is keyed on the blob's `writeKey`, and each owed event
 * is keyed on its id, so the later Fail writes nothing twice.
 */

import { err, ok, type Result } from "neverthrow";
import { match, P } from "ts-pattern";
import type { Transaction, Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import {
  buildTurnSettledEvent,
  type CooldownCauseClass,
  conversationCooldownLapseArmed,
} from "../../temporal/events.js";
import type { OwedEvent } from "../../temporal/owed/events.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type OwedEventStore, refusedOf } from "../../temporal/store/index.js";
import { COOLDOWN_LAPSE_CAPS, cooldownLapseArmedEventId, nextCooldownState } from "../cooldown.js";
import type {
  ConversationNotFound,
  FailTurnAndArmArgs,
  FailTurnVerdict,
} from "../handle-message/turn-activities.js";
import {
  failStageTurn,
  readStageTurnFailed,
  type StageRunFailed,
} from "../pipeline/fail-stage-turn.js";
import type { StageRunStore } from "../pipeline/store/stage-runs.js";
import type { ConversationStore } from "../store/index.js";
import type { CooldownState, TurnFailureKindValue } from "../store/schema.js";
import type { TurnIterationStore } from "../store/turn-iterations.js";
import type { Turn, TurnStore } from "../store/turns.js";

const log = logger.child({ component: "turn.fail-turn" });

export interface FailTurnDeps {
  runInTx: Transactor;
  turnStore: Pick<
    TurnStore,
    "boundExitWrite" | "lockConversationForTurn" | "findTurnByExecutionKey" | "failTurn"
  > &
    Pick<TurnIterationStore, "closeFailedTurnRows">;
  conversationStore: Pick<ConversationStore, "writeCooldownState">;
  stageRuns: Pick<StageRunStore, "findRunNamingTurn" | "lockStageRun" | "failStageRun">;
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/**
 * `conversationId`, the execution key, the kind and the write key: the
 * workflow's `turnFailedWriteKey`, or the lane report's `turnReportWriteKey`.
 */
export type FailTurnArgs = FailTurnAndArmArgs;

/** What a kind does to the cooldown (design/turn-workflow.md → `turns`, the kind table). */
type KindCooldown = { arms: true; causeClass: CooldownCauseClass } | { arms: false };

function kindCooldown(kind: TurnFailureKindValue): KindCooldown {
  return match(kind)
    .returnType<KindCooldown>()
    .with("internal", () => ({ arms: true, causeClass: "bug" }))
    .with("bad_request", "auth", "billing", () => ({ arms: true, causeClass: "B" }))
    .with("provider_unavailable", "timed_out", () => ({ arms: true, causeClass: "A" }))
    .with("abandoned", "cancelled", "terminated", "operator", "rows_deleted", "released", () => ({
      arms: false,
    }))
    .exhaustive();
}

/**
 * What failing `turn` with `kind` does to the cooldown. A pipeline turn arms
 * none: the cooldown throttles a conversation's chat turns, and no arrival
 * retries a stage (design/stage-workflow.md → Decision).
 */
function turnCooldown(turn: Turn, kind: TurnFailureKindValue): KindCooldown {
  return match(turn.batchSource)
    .returnType<KindCooldown>()
    .with("user", "scheduled", () => kindCooldown(kind))
    .with("pipeline", () => ({ arms: false }))
    .exhaustive();
}

/** How many superseded write keys a cooldown blob keeps. */
const PRIOR_WRITE_KEYS_CAP = 3;

interface Written {
  verdict: FailTurnVerdict;
  /** The owed events the transaction recorded; the relay is woken for them after the commit. */
  recorded: number;
  refused: ReturnType<typeof refusedOf>;
}

export async function failTurn(
  deps: FailTurnDeps,
  args: FailTurnArgs,
): Promise<Result<FailTurnVerdict, ConversationNotFound>> {
  const { turnStore } = deps;
  const written = await deps.runInTx(async (tx): Promise<Result<Written, ConversationNotFound>> => {
    await turnStore.boundExitWrite(tx);
    const locked = await turnStore.lockConversationForTurn(tx, args.conversationId);
    if (locked === undefined) return err({ kind: "conversation_not_found" });
    const recorded = locked.cooldownState;
    const turn = await turnStore.findTurnByExecutionKey(tx, args.executionKey);
    const nothing = (verdict: FailTurnVerdict): Result<Written, ConversationNotFound> =>
      ok({ verdict, recorded: 0, refused: [] });

    if (recorded?.writeKey === args.writeKey) {
      // The write committed before: its verdict is the turn it failed and the
      // blob it wrote, whatever kind the retry carries.
      const replayed = match(turn)
        .returnType<FailTurnVerdict>()
        .with({ status: "failed" }, ({ id, failureKind }) =>
          match(kindCooldown(failureKind))
            .returnType<FailTurnVerdict>()
            .with({ arms: true }, ({ causeClass }) => armed(id, recorded, causeClass))
            .with({ arms: false }, () => noArmingFail(args.writeKey))
            .exhaustive(),
        )
        .with(undefined, { status: P.union("open", "paused", "completed", "interrupted") }, () =>
          noArmingFail(args.writeKey),
        )
        .exhaustive();
      return nothing(replayed);
    }
    if (recorded?.priorWriteKeys?.includes(args.writeKey)) return nothing({ kind: "superseded" });
    if (turn === undefined) return nothing({ kind: "no_turn" });
    const cooldown = turnCooldown(turn, args.kind);

    return match(turn)
      .returnType<Promise<Result<Written, ConversationNotFound>>>()
      .with({ status: P.union("completed", "interrupted") }, async ({ id, status }) =>
        nothing({ kind: "settled", turnId: id, status }),
      )
      .with({ status: "failed" }, async (failed) =>
        nothing(
          !cooldown.arms && failed.failureKind === args.kind
            ? {
                kind: "failed",
                turnId: failed.id,
                stageRun: await stageRunOf(failed, (ref) => readStageTurnFailed(tx, deps, ref)),
              }
            : { kind: "settled", turnId: failed.id, status: "failed" },
        ),
      )
      .with({ status: P.union("open", "paused") }, async (open) => {
        const failed = match(await turnStore.failTurn(tx, locked, args.executionKey, args.kind))
          .returnType<Turn>()
          .with({ kind: "transitioned" }, ({ turn: transitioned }) => transitioned)
          // The conversation write holds the open turn open for the transaction.
          .with({ kind: "stale" }, { kind: "not_found" }, ({ kind }) => {
            throw new Error(`fail: turn ${open.id} read ${kind} under its lock`);
          })
          .exhaustive();
        match(await turnStore.closeFailedTurnRows(tx, open.id))
          .with({ kind: "closed" }, () => undefined)
          // The turn this transaction failed is `failed` and exists.
          .with({ kind: "turn_stale" }, { kind: "not_found" }, ({ kind }) => {
            throw new Error(`fail: closing turn ${open.id}'s rows read ${kind}`);
          })
          .exhaustive();
        const settlement = settlementWake(args.conversationId, failed);
        const arming = cooldown.arms
          ? await arm(deps, tx, args, recorded, locked.now, cooldown.causeClass, open.id)
          : null;
        const events = [...settlement, ...(arming?.events ?? [])];
        const outcomes = events.length > 0 ? await deps.owedEvents.record(tx, events) : [];
        const stageRun = await stageRunOf(open, (ref) => failStageTurn(tx, deps, ref, args.kind));
        return ok({
          verdict: arming?.verdict ?? { kind: "failed", turnId: open.id, stageRun },
          recorded: events.length,
          refused: refusedOf(outcomes),
        });
      })
      .exhaustive();
  });
  return written.map(({ verdict, recorded, refused }) => {
    if (refused.length > 0) {
      log.error({ conversationId: args.conversationId, refused }, "fail: owed events refused");
    }
    // After the commit; the relay's own period covers a lost wake.
    if (recorded > 0) void deps.relay.wake();
    return verdict;
  });
}

/** `arm` on a pipeline turn's run; null for a chat turn, which has none. */
async function stageRunOf(
  turn: Turn,
  arm: (ref: { turnId: string; conversationId: string }) => Promise<StageRunFailed>,
): Promise<StageRunFailed | null> {
  return match(turn.batchSource)
    .returnType<Promise<StageRunFailed | null>>()
    .with("user", "scheduled", async () => null)
    .with("pipeline", () => arm({ turnId: turn.id, conversationId: turn.conversationId }))
    .exhaustive();
}

/** The settlement wake, when the store set the turn's `settlement_wake` `owed`. */
function settlementWake(conversationId: string, turn: Turn): ReadonlyArray<OwedEvent> {
  return match(turn.settlementWake)
    .returnType<ReadonlyArray<OwedEvent>>()
    .with("owed", () => [buildTurnSettledEvent({ conversationId, turnId: turn.id })])
    .with("none", "consumed", "redriven", () => [])
    .exhaustive();
}

/** The keyed cooldown write, and the lapse wake a streak's first failure owes. */
async function arm(
  deps: FailTurnDeps,
  tx: Transaction,
  args: FailTurnArgs,
  recorded: CooldownState | null,
  now: Date,
  causeClass: CooldownCauseClass,
  turnId: string,
): Promise<{ verdict: FailTurnVerdict; events: ReadonlyArray<OwedEvent> }> {
  const priorWriteKeys = [
    ...(recorded?.writeKey === undefined ? [] : [recorded.writeKey]),
    ...(recorded?.priorWriteKeys ?? []),
  ].slice(0, PRIOR_WRITE_KEYS_CAP);
  const state: CooldownState = {
    ...nextCooldownState(recorded, now),
    writeKey: args.writeKey,
    ...(priorWriteKeys.length > 0 && { priorWriteKeys }),
  };
  await deps.conversationStore.writeCooldownState(tx, args.conversationId, state);
  const lapse: ReadonlyArray<OwedEvent> =
    state.consecutiveFailures === 1
      ? [
          {
            ...conversationCooldownLapseArmed.create({
              conversationId: args.conversationId,
              writeKey: args.writeKey,
              cooldownSeconds: state.cooldownSeconds,
              ...COOLDOWN_LAPSE_CAPS,
            }),
            id: cooldownLapseArmedEventId(args.writeKey),
          },
        ]
      : [];
  return { verdict: armed(turnId, state, causeClass), events: lapse };
}

/** Only an arming Fail of the key's turn writes its key into the blob. */
function noArmingFail(writeKey: string): never {
  throw new Error(`fail: the cooldown holds write ${writeKey} with no arming Fail`);
}

function armed(
  turnId: string,
  state: CooldownState,
  causeClass: CooldownCauseClass,
): FailTurnVerdict {
  return {
    kind: "armed",
    turnId,
    lastErroredAt: state.lastErroredAt,
    cooldownSeconds: state.cooldownSeconds,
    consecutiveFailures: state.consecutiveFailures,
    causeClass,
  };
}
