import { ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { isMatching, match, P } from "ts-pattern";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import { logger } from "../../logger.js";
import type {
  DeliveryRouter,
  RoutingContext,
  StreamDeliveryError,
} from "../../transport/delivery-router.js";
import { DEFAULT_MAX_ITERATIONS } from "../loop.js";
import { type DegradeSubtype, synthesizeDegradedReply } from "../repair.js";
import type { AgentStore } from "../store/index.js";
import type { TurnDegradeReasonValue } from "../store/schema.js";
import type { TurnIterationWithResults } from "../store/turn-iterations.js";
import type { Turn } from "../store/turns.js";
import { withPlainFailures } from "./provider-failure.js";
import { type RebuildTurnViewDeps, rebuildTurnView } from "./rebuild-turn-view.js";
import {
  frozenTools,
  type ReplayedTurn,
  replayTurnEnding,
  streamShowsKept,
  type TurnEnding,
} from "./replay-turn-ending.js";
import { type EndingTurn, loadEndingTurn } from "./resolve-reply-targets.js";

export interface DegradedReplyDeps extends Omit<RebuildTurnViewDeps, "agentStore"> {
  agentStore: RebuildTurnViewDeps["agentStore"] &
    Pick<
      AgentStore,
      | "getTurn"
      | "getConversation"
      | "getTurnInputs"
      | "getProfile"
      | "getTurnIteration"
      | "listTurnIterations"
      | "insertCapIteration"
      | "setIterationApology"
    >;
  deliveryRouter: Pick<DeliveryRouter, "prepareAppend">;
  resolveProvider: LlmProviderResolver;
}

type DegradedEnding = Extract<TurnEnding, { kind: "degraded" }>;

export interface DegradedReplyArgs {
  turnId: string;
  /** The degrade `llmIteration` or `completeIteration` returned, or `iteration_cap` at the cap. */
  reason: TurnDegradeReasonValue;
  /** The activity's lease, `10 × generation + attempt`, which the cap's row carries. */
  lease: number;
}

/**
 * The degraded off-ramp's reply (design/turn-workflow.md → The ending): the
 * cap's row at the cap, the apology written once, then appended to the
 * turn's stream, or else the degraded iteration's output taken back once per
 * handle. The synthesis's provider failures reach its log as their kind and
 * status only.
 *
 * @public `turnWorkflow`'s `degradedReply` activity, build step 5.
 */
export async function degradedReply(
  deps: DegradedReplyDeps,
  args: DegradedReplyArgs,
): Promise<void> {
  const ending = await loadEndingTurn(deps, args.turnId);
  if (!isOpen(ending.turn)) return;
  const turnLogger = logger.child({ turnId: args.turnId, reason: args.reason });

  const rows = await degradedRows(deps, args);
  if (rows === null) return;
  const replayed = replayTurnEnding(rows, frozenTools(ending.inputs));
  const degraded = match(replayed.ending)
    .with({ kind: "degraded" }, (found) => found)
    .with({ kind: P.union("final", "truncated") }, () => {
      throw new Error(`degradedReply: turn ${args.turnId} ended on a reply`);
    })
    .exhaustive();

  const apology =
    degraded.apology ?? (await writeApology(deps, { ending, replayed, degraded, turnLogger }));
  if (apology === null) return;
  await appendApology(deps, {
    ending,
    replayed,
    apology,
    discards: discardsOutput(rows, degraded.iteration) ? degraded.iteration : null,
    turnLogger,
  });
}

/**
 * The degraded iteration's output is not kept: a post-stream degrade's
 * `partial` outcome. A stuck loop's drained output is kept; the cap's row
 * streamed nothing.
 */
function discardsOutput(rows: ReadonlyArray<TurnIterationWithResults>, iteration: number): boolean {
  const row = rows.find((held) => held.iteration.iteration === iteration)?.iteration;
  return match(row)
    .with({ status: "degraded", outcome: { kind: "partial" } }, () => true)
    .with({ status: "degraded", outcome: { kind: "drained" } }, () => false)
    .with({ status: P.union("open", "awaiting_tools", "completed", "failed") }, undefined, () => {
      throw new Error(`degradedReply: iteration ${iteration} is not degraded`);
    })
    .exhaustive();
}

/**
 * The turn's iterations ending on its degraded one: at the cap, with the
 * cap's row inserted. Null when the turn left `open` meanwhile.
 */
async function degradedRows(
  deps: DegradedReplyDeps,
  args: DegradedReplyArgs,
): Promise<ReadonlyArray<TurnIterationWithResults> | null> {
  const rows = await deps.runInTx((tx) => deps.agentStore.listTurnIterations(tx, args.turnId));
  const last = rows.at(-1)?.iteration;
  if (last === undefined) throw new Error(`degradedReply: turn ${args.turnId} has no iteration`);
  const mismatch = (): never => {
    throw new Error(
      `degradedReply: iteration ${last.iteration} of turn ${args.turnId} is ${last.status}, not degraded for ${args.reason}`,
    );
  };
  return match([last, args.reason] as const)
    .returnType<Promise<ReadonlyArray<TurnIterationWithResults> | null>>()
    .with([{ status: "degraded" }, P._], async ([{ degradeReason }, reason]) =>
      isMatching(reason, degradeReason) ? rows : mismatch(),
    )
    .with(
      [{ status: "completed", iteration: DEFAULT_MAX_ITERATIONS }, "iteration_cap"],
      async () => {
        const inserted = await deps.runInTx((tx) =>
          deps.agentStore.insertCapIteration(tx, {
            turnId: args.turnId,
            iteration: DEFAULT_MAX_ITERATIONS + 1,
            lease: args.lease,
          }),
        );
        return match(inserted)
          .returnType<ReadonlyArray<TurnIterationWithResults> | null>()
          .with({ kind: "transitioned" }, ({ iteration }) => [
            ...rows,
            { iteration, toolResults: [] },
          ])
          .with({ kind: "turn_stale" }, () => null)
          .with({ kind: P.union("stale", "not_found") }, ({ kind }) => {
            throw new Error(`degradedReply: the cap's row of turn ${args.turnId} read ${kind}`);
          })
          .exhaustive();
      },
    )
    .with([{ status: P.union("open", "awaiting_tools", "completed", "failed") }, P._], async () =>
      mismatch(),
    )
    .exhaustive();
}

/**
 * Synthesize the apology and write it once: the stored text when another
 * attempt wrote first, null when the turn left `open`.
 */
async function writeApology(
  deps: DegradedReplyDeps,
  args: {
    ending: EndingTurn;
    replayed: ReplayedTurn;
    degraded: DegradedEnding;
    turnLogger: Logger;
  },
): Promise<string | null> {
  const { ending, replayed, turnLogger } = args;
  const { iteration } = args.degraded;
  const { turn, inputs } = ending;
  if (turn.userMessageId === null) {
    throw new Error(`degradedReply: prepared turn ${turn.id} has no user row`);
  }
  const transcript = await rebuildTurnView(deps, {
    conversationId: turn.conversationId,
    userMessageId: turn.userMessageId,
    inputs,
    log: turnLogger,
  });

  // The fence: the call runs only for an open turn whose row holds no apology.
  const fenced = await deps.runInTx(async (tx) => {
    const current = await deps.agentStore.getTurn(tx, turn.id);
    if (current === undefined || !isOpen(current)) return { kind: "settled" as const };
    const row = await deps.agentStore.getTurnIteration(tx, turn.id, iteration);
    return match(row)
      .returnType<{ kind: "unwritten" } | { kind: "written"; apology: string }>()
      .with({ status: "degraded", apology: P.string }, ({ apology }) => ({
        kind: "written",
        apology,
      }))
      .with({ status: "degraded" }, () => ({ kind: "unwritten" }))
      .with({ status: P.union("open", "awaiting_tools", "completed", "failed") }, undefined, () => {
        throw new Error(`degradedReply: iteration ${iteration} of turn ${turn.id} is not degraded`);
      })
      .exhaustive();
  });
  const settled = match(fenced)
    .returnType<{ apology: string | null } | null>()
    .with({ kind: "settled" }, () => ({ apology: null }))
    .with({ kind: "written" }, ({ apology }) => ({ apology }))
    .with({ kind: "unwritten" }, () => null)
    .exhaustive();
  if (settled !== null) return settled.apology;

  // A resolution failure keeps its type; a failed call rethrows as its kind
  // and status, which is all the synthesis's log line carries of it.
  const resolved = await deps.resolveProvider(inputs.snapshot.model);
  const provider = withPlainFailures(resolved.provider);
  const { reason, subtype } = synthesisReason(args.degraded.reason);
  const { text } = await synthesizeDegradedReply({
    provider,
    model: replayed.model ?? inputs.snapshot.model,
    system: transcript.system,
    tools: transcript.tools,
    messages: [...transcript.messages, ...replayed.appended],
    reason,
    subtype,
    clearToolResults: inputs.limits.compaction.clearToolResults,
    log: turnLogger,
  });

  const written = await deps.runInTx((tx) =>
    deps.agentStore.setIterationApology(tx, { turnId: turn.id, iteration, apology: text }),
  );
  return match(written)
    .returnType<string | null>()
    .with({ kind: "transitioned" }, () => text)
    .with({ kind: "stale", iteration: { status: "degraded" } }, ({ iteration: stored }) => {
      if (stored.apology === null) throw new Error("a stale apology write holds no apology");
      return stored.apology;
    })
    .with({ kind: "turn_stale" }, () => null)
    .with(
      {
        kind: "stale",
        iteration: { status: P.union("open", "awaiting_tools", "completed", "failed") },
      },
      { kind: "not_found" },
      () => {
        throw new Error(`degradedReply: iteration ${iteration} of turn ${turn.id} is not degraded`);
      },
    )
    .exhaustive();
}

/** The degrade as the synthesis names it: the cap with no subtype, a stuck loop as `stuck_loop`. */
function synthesisReason(degraded: TurnDegradeReasonValue): {
  reason: string;
  subtype: DegradeSubtype | null;
} {
  return match(degraded)
    .returnType<{ reason: string; subtype: DegradeSubtype | null }>()
    .with("iteration_cap", () => ({ reason: "iteration_cap", subtype: null }))
    .with("stuck_loop", "stuck_loop_cumulative", (subtype) => ({ reason: "stuck_loop", subtype }))
    .with(
      "empty_end_turn",
      "stream_truncation",
      "refusal",
      "context_overflow",
      "max_tokens",
      (subtype) => ({ reason: subtype, subtype }),
    )
    .exhaustive();
}

/**
 * Append the apology to the turn's stream when the stream shows what the turn
 * keeps ({@link streamShowsKept}). Otherwise the text goes to final delivery,
 * and the stream takes back the degraded iteration's output when the turn
 * discards it, once per handle (`AppendStream.takeBack`), so a retry sends a
 * handle that took it nothing. A push or take-back that fails is logged; its
 * session's text is uncovered either way. A closed key gets nothing.
 */
async function appendApology(
  deps: DegradedReplyDeps,
  args: {
    ending: EndingTurn;
    replayed: ReplayedTurn;
    apology: string;
    /** The degraded iteration, when the turn discards its output; else null. */
    discards: number | null;
    turnLogger: Logger;
  },
): Promise<void> {
  const { ending, replayed, apology, turnLogger } = args;
  const profile = await deps.runInTx((tx) =>
    deps.agentStore.getProfile(tx, ending.inputs.snapshot.profileId),
  );
  const ctx: RoutingContext = {
    ...ending.routing,
    streamKey: ending.turn.executionKey,
    ...(profile !== undefined && {
      streamOpts: { chunkChars: profile.streamChunkChars, allowEdits: profile.streamEdits },
    }),
  };
  const prepared = await deps.deliveryRouter.prepareAppend(ctx);
  if (prepared.isErr()) return;
  const stream = prepared.value;
  const action: StreamAction = streamShowsKept(replayed)
    ? { kind: "apology" }
    : args.discards === null
      ? { kind: "none" }
      : { kind: "take_back", iteration: args.discards };
  const sent = await match(action)
    .returnType<Promise<Result<void, StreamDeliveryError>>>()
    .with({ kind: "apology" }, () => stream.push({ type: "text_delta", text: apology }))
    .with({ kind: "take_back" }, ({ iteration }) => stream.takeBack(iteration))
    .with({ kind: "none" }, async () => ok(undefined))
    .exhaustive();
  if (sent.isErr()) {
    turnLogger.warn(
      {
        action: action.kind,
        failedSessionIds: sent.error.failures.map(({ sessionId }) => sessionId),
      },
      "the degraded reply's stream missed a session; final delivery reaches it",
    );
  }
}

/** What `degradedReply` sends the stream: the apology, the degraded iteration's take-back, or nothing. */
type StreamAction =
  { kind: "apology" } | { kind: "take_back"; iteration: number } | { kind: "none" };

function isOpen(turn: Turn): boolean {
  return match(turn)
    .with({ status: "open" }, () => true)
    .with({ status: P.union("completed", "failed") }, () => false)
    .exhaustive();
}
