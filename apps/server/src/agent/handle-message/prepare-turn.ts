import { err, ok, type Result } from "neverthrow";
import * as R from "remeda";
import { match } from "ts-pattern";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import type { DeliveryRouter } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { VoiceBundle, VoiceProviderResolver } from "../../voice/resolver.js";
import { loadTurnHistoryUnder } from "../conversation/load-turn-history.js";
import type { AgentStore } from "../store/index.js";
import type { Turn } from "../store/turns.js";
import { refOriginals } from "../stored-content.js";
import { failEmptiedTurn } from "../turn/admit-wake.js";
import type { RecordTurnUserMessageError } from "../turn/record-turn-user-message.js";
import {
  batchCursors,
  type InboundRow,
  type SubstitutedInbound,
  substituteTranscripts,
  turnRouting,
} from "./inbound-batch.js";
import { type PrepareTurnViewDeps, prepareTurnView } from "./prepare-turn-view.js";
import {
  type RecordUserMessageDeps,
  transcribeVoice,
  writeTurnUserRow,
} from "./record-user-message.js";
import {
  attemptBuild,
  type BuildAttempt,
  type BuildInputs,
  type BuildOutcome,
  type BuiltTurn,
  type PreparedTurn,
  type PrepareTurnError,
  settleTurnInputs,
  silentDelivery,
} from "./settle-turn-inputs.js";
import type { PrepareTurnArgs } from "./turn-activities.js";
import { viewRewriteOf } from "./view-rewrite.js";

export interface PrepareTurnDeps
  extends Omit<PrepareTurnViewDeps, "deliveryRouter" | "shouldSummarize" | "abandoned" | "isStop">,
    RecordUserMessageDeps {
  agentStore: AgentStore;
  transportStore: TransportStore;
  attachments: AttachmentStore;
  /** Read for the reply targets' voice capability only: preparation opens no stream. */
  deliveryRouter: Pick<DeliveryRouter, "resolveReplyTargets">;
  voiceResolver?: VoiceProviderResolver;
  /** Where the `rows_deleted` Fail records the settlement wake it owes. */
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
}

/**
 * Prepare an admitted turn for its first iteration: its user row, the view
 * its requests send (summarization and compaction, the system-prompt epoch,
 * the stored turn context) and its frozen inputs, `turn_inputs`, written
 * last. Idempotent on those rows: a turn whose inputs are stored returns
 * their voice decision and writes nothing, and a re-run of a partial attempt
 * finds each committed row by its key and writes it no second time
 * (design/turn-workflow.md → Activities). An attempt that finds another's
 * summary or inputs before its summarization call abandons its build and
 * builds again over them, a bounded number of times; a turn still
 * unsettled after the last build throws.
 *
 * `turn_failed` for a turn that failed before its inputs were frozen, and
 * for an attempt of a generation the turn has resumed past: a late attempt
 * from before a pause, which builds and freezes nothing.
 */
export function prepareTurn(
  deps: PrepareTurnDeps,
  args: PrepareTurnArgs,
): Promise<Result<PreparedTurn, PrepareTurnError>> {
  return settleTurnInputs(deps, args, chatBuild(deps));
}

/**
 * Write an open turn's user row and settle its view, as `prepareTurn` does
 * before it freezes the inputs this returns. The transcript is the one those
 * inputs rebuild (`rebuildTurnView`).
 *
 * Each write is keyed so a re-run finds it: the user row on
 * `turns.user_message_id`, whose presence also skips transcription and
 * arrival; the summary on its conversation and cutoff, under which a re-run
 * then loads its history; the epoch on the turn's user row; the turn context
 * on the same row, whose stored voice decision the inputs carry. A provider
 * failure the recorder threw is its kind, unless another attempt settled the
 * turn first (`superseded`); a `bad_request` on the turn's first count marks
 * the originals its rows carried rejected first. Anything else throws.
 *
 * @public `prepareTurn` stores what this builds; the view's tests compare its
 * transcript with the rebuild.
 */
export function buildTurnInputs(
  deps: PrepareTurnDeps,
  args: { turn: Extract<Turn, { status: "open" }> },
): Promise<Result<BuiltTurn, PrepareTurnError>> {
  return attemptBuild(deps, args.turn, chatBuild(deps));
}

/** `build` over the attempt's fenced and recorded deps. */
function chatBuild(deps: PrepareTurnDeps): BuildInputs {
  return (turn, attempt) => {
    const { failures, fence } = attempt;
    return build(
      {
        ...deps,
        agentStore: attempt.agentStore,
        resolveProvider: attempt.resolveProvider,
        memory: fence.memory(failures.memory(deps.memory)),
        deliveryRouter: preparationDelivery(deps.deliveryRouter),
        ...attempt.compaction,
      },
      attempt,
      turn,
    );
  };
}

type BuildDeps = Omit<PrepareTurnDeps, "deliveryRouter"> & PrepareTurnViewDeps;

/**
 * The delivery router as preparation reads it: the voice capability of the
 * turn's reply targets, through `resolveReplyTargets`, with no stream opened.
 */
function preparationDelivery(
  router: Pick<DeliveryRouter, "resolveReplyTargets">,
): Pick<DeliveryRouter, "prepare"> {
  return {
    prepare: async (ctx) => {
      const targets = await router.resolveReplyTargets(ctx);
      return silentDelivery(targets.some((target) => target.voice));
    },
  };
}

async function build(
  deps: BuildDeps,
  { steps, failures, fence, turnLogger }: BuildAttempt,
  turn: Extract<Turn, { status: "open" }>,
): Promise<BuildOutcome> {
  const { conversationId } = turn;
  const { conversation, profile, inboundMessages } = await deps.runInTx(async (tx) => {
    const conv = await deps.agentStore.getConversation(tx, conversationId);
    if (conv === undefined) throw new Error(`prepareTurn: no conversation ${conversationId}`);
    return {
      conversation: conv,
      profile: await deps.agentStore.getProfile(tx, conv.profileId),
      inboundMessages: await deps.agentStore.listInboundRows(tx, turn.inboundIds),
    };
  });
  if (profile === undefined) throw new Error(`prepareTurn: no profile ${conversation.profileId}`);
  if (inboundMessages.length === 0 && turn.userMessageId === null) return failEmptied(deps, turn);
  const snapshot = {
    profileId: conversation.profileId,
    model: profile.model,
    summarizationModel: profile.summarizationModel ?? profile.model,
  };
  const voiceBundle = fence.voice(failures.voice(await deps.voiceResolver?.()));

  const recorded = await recordUserRow(deps, {
    turn,
    inboundMessages,
    voiceBundle,
    snapshot,
  });
  if (recorded.isErr()) {
    return (
      match(recorded.error)
        .returnType<BuildOutcome>()
        .with({ kind: "turn_settled" }, () => ({ kind: "turn_failed" }))
        // No speech-to-text configured is the operator's to fix, as a route's credentials are.
        .with({ kind: "no_stt" }, () => ({
          kind: "failed",
          failure: { kind: "auth", status: null, step: null },
        }))
        .exhaustive()
    );
  }
  const { userMessageId, substitutedMessages } = recorded.value;

  const recordedContext = await deps.runInTx((tx) =>
    deps.agentStore.getTurnContext(tx, userMessageId),
  );
  const { history, summaryCutoff } = await loadTurnHistoryUnder(deps, {
    conversationId,
    turnRow: { kind: "message", id: userMessageId },
    summary: { kind: "latest" },
    // A re-run finds the context an earlier attempt stored, which the view
    // replaces: the row reads as the attempt that stored it read it.
    turnRowContext: "omitted",
  });
  if (history.turn === null) throw new Error("prepareTurn: the history named no turn row");
  const transcript = { history, turn: history.turn };

  const { frozen, turnModel, view, compacted, finalize } = await prepareTurnView(
    steps,
    steps.run,
    deps,
    {
      conversationId,
      runId: turn.executionKey,
      conversation,
      snapshot,
      batchSource: turn.batchSource,
      routing: turnRouting(
        turn.batchSource,
        inboundMessages.map((row) => row.id),
      ),
      voiceBundle,
      lastInboundContent: inboundMessages.at(-1)?.content ?? "",
      // A re-run keeps the decision the context an earlier attempt stored shows.
      recordedVoiceMode: recordedContext?.context.voiceMode ?? null,
      substitutedMessages,
      transcript,
      turnLogger,
    },
  );
  // Compaction swallows a failed count or resolution into truncation; the
  // turn fails with it instead, before it settles an epoch on that view.
  if (fence.superseded()) return { kind: "superseded" };
  if (failures.first() !== null) return { kind: "provider_failed" };
  const finalized = await finalize();

  const { storedCutoff } = compacted;
  const { storedSummary, epoch, storedContext } = await deps.runInTx(async (tx) => ({
    storedSummary:
      storedCutoff === null
        ? undefined
        : await deps.agentStore.getSummaryThrough(tx, conversationId, storedCutoff),
    epoch: await deps.agentStore.findSystemPromptSnapshot(
      tx,
      conversationId,
      finalized.epoch.openedBy,
    ),
    storedContext: await deps.agentStore.getTurnContext(tx, userMessageId),
  }));
  if (epoch === undefined) throw new Error("prepareTurn: the turn's epoch has no snapshot row");
  if (storedContext === undefined) {
    throw new Error("prepareTurn: the turn's user row has no stored turn context");
  }
  const { attachments, compaction, ...modelLimits } = turnModel.limits;
  if (attachments === undefined || compaction === undefined) {
    throw new Error(
      "prepareTurn: the turn's frozen limits carry no attachment or compaction policy",
    );
  }

  return {
    kind: "built",
    inputs: {
      snapshot,
      toolTable: frozen.systemPromptArgs.toolTable,
      // The stored context's, which an overlapping attempt may have decided.
      voiceMode: storedContext.context.voiceMode,
      coreMemoryScope: frozen.coreMemoryScope,
      limits: { ...modelLimits, attachments, compaction },
      lastTokens: compacted.lastTokens,
      pins: {
        compactionCutoff: storedCutoff ?? summaryCutoff,
        attachmentCutoff: view.cutoff.cutoff,
        prompt: { kind: "epoch", snapshotId: epoch.id },
        viewRewrite: viewRewriteOf({
          rewrite: compacted.rewrite,
          messageIds: history.messageIds,
          storedSummary: storedSummary?.summary ?? null,
        }),
      },
    },
    transcript: finalized.transcript,
    sentOriginals: R.unique(history.messages.flatMap(({ content }) => refOriginals(content))),
  };
}

/**
 * A turn none of whose rows is left before its user row, every one deleted
 * with its channel. `turn_failed` in both cases, writing the `rows_deleted`
 * Fail under the conversation's lock only while the turn is open at the
 * generation the build read with no user row, as admission's replay fails
 * it. A turn another attempt gave its user row since this one read it is
 * `superseded`, to build again over the rows.
 */
async function failEmptied(
  deps: BuildDeps,
  turn: Extract<Turn, { status: "open" }>,
): Promise<BuildOutcome> {
  const emptied = await deps.runInTx(async (tx) => {
    const locked = await deps.agentStore.lockConversationForTurn(tx, turn.conversationId);
    if (locked === undefined)
      throw new Error(`prepareTurn: no conversation ${turn.conversationId}`);
    const current = await deps.agentStore.getTurn(tx, turn.id);
    if (current?.status !== "open" || current.pauses !== turn.pauses) {
      return { kind: "settled" } as const;
    }
    if (current.userMessageId !== null) return { kind: "recorded" } as const;
    const written = await failEmptiedTurn(
      tx,
      { turnStore: deps.agentStore, owedEvents: deps.owedEvents },
      locked,
      current,
    );
    return { kind: "failed", ...written } as const;
  });
  return match(emptied)
    .returnType<BuildOutcome>()
    .with({ kind: "settled" }, () => ({ kind: "turn_failed" }))
    .with({ kind: "recorded" }, () => ({ kind: "superseded" }))
    .with({ kind: "failed" }, ({ recorded, refused }) => {
      if (refused.length > 0) {
        logger.error(
          { conversationId: turn.conversationId, refused },
          "prepareTurn: owed events refused",
        );
      }
      // After the commit; the relay's own period covers a lost wake.
      if (recorded > 0) void deps.relay.wake();
      return { kind: "turn_failed" };
    })
    .exhaustive();
}

/**
 * The turn's user row, written once: a turn that has one skips transcription
 * and arrival, and reads its batch without transcripts, which only the recall
 * query reads.
 */
async function recordUserRow(
  deps: BuildDeps,
  args: {
    turn: Extract<Turn, { status: "open" }>;
    inboundMessages: ReadonlyArray<InboundRow>;
    voiceBundle: VoiceBundle | undefined;
    snapshot: { profileId: string; model: string };
  },
): Promise<
  Result<
    { userMessageId: string; substitutedMessages: ReadonlyArray<SubstitutedInbound> },
    RecordTurnUserMessageError | { kind: "no_stt" }
  >
> {
  const { turn, inboundMessages } = args;
  if (turn.userMessageId !== null) {
    return ok({
      userMessageId: turn.userMessageId,
      substitutedMessages: substituteTranscripts(inboundMessages, []),
    });
  }
  const transcribed = await transcribeVoice(deps, {
    inboundMessages,
    voiceBundle: args.voiceBundle,
  });
  if (transcribed.isErr()) return err(transcribed.error);
  const substitutedMessages = substituteTranscripts(inboundMessages, transcribed.value);
  const written = await writeTurnUserRow(deps, {
    conversationId: turn.conversationId,
    snapshot: args.snapshot,
    turnId: turn.id,
    generation: turn.pauses,
    maxInboundId: batchCursors(inboundMessages).maxInboundId,
    substitutedMessages,
  });
  return written.map(({ userMessageId }) => ({ userMessageId, substitutedMessages }));
}
