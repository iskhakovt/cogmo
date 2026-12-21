import { err, ok, type Result } from "neverthrow";
import type { Logger } from "pino";
import { match } from "ts-pattern";
import type { Durable } from "../../inngest/durable.js";
import { logger } from "../../logger.js";
import type { AttachmentStore } from "../../transport/attachment-store.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { VoiceBundle, VoiceProviderResolver } from "../../voice/resolver.js";
import { loadTurnHistoryUnder } from "../conversation/load-turn-history.js";
import type { AgentStore } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { Turn } from "../store/turns.js";
import type { Transcript } from "../transcript.js";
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
  classifyingResolver,
  classifyingVoice,
  ProviderFailure,
  type ProviderFailureKind,
} from "./provider-failure.js";
import {
  type RecordUserMessageDeps,
  transcribeVoice,
  writeTurnUserRow,
} from "./record-user-message.js";
import { viewRewriteOf } from "./view-rewrite.js";

export interface PrepareTurnDeps extends PrepareTurnViewDeps, RecordUserMessageDeps {
  agentStore: AgentStore;
  transportStore: TransportStore;
  attachments: AttachmentStore;
  voiceResolver?: VoiceProviderResolver;
}

/** A prepared turn's voice decision, or a turn that failed before it was prepared. */
export type PreparedTurn = { kind: "prepared"; voice: boolean } | { kind: "turn_failed" };

/**
 * Why a turn couldn't be prepared, by the provider failure that stopped it
 * (`ProviderFailureKind`): `provider_unavailable` retries, then pauses;
 * `auth` and `billing` pause; `bad_request` fails the turn
 * (design/turn-workflow.md → Activities).
 */
export type PrepareTurnError = { kind: ProviderFailureKind };

/** What {@link buildTurnInputs} settled: the inputs to freeze and the transcript they rebuild. */
export type BuiltTurn =
  | { kind: "built"; inputs: FrozenTurnInputsValue; transcript: Transcript }
  | { kind: "turn_failed" };

/** Every step body runs inline, once per call: `prepareTurn` is idempotent on rows instead. */
const INLINE: Pick<Durable, "run"> = { run: (_id, body) => body() };

/**
 * Prepare an admitted turn for its first iteration: its user row, the view
 * its requests send (summarization and compaction, the system-prompt epoch,
 * the stored turn context) and its frozen inputs, `turn_inputs`, written
 * last. Idempotent on those rows: a turn whose inputs are stored returns
 * their voice decision and writes nothing, and a re-run of a partial attempt
 * finds each committed row by its key and writes it no second time
 * (design/turn-workflow.md → Activities).
 *
 * `turn_failed` for a turn that failed before it was prepared.
 *
 * @public `turnWorkflow`'s `prepareTurn` activity, build step 5.
 */
export async function prepareTurn(
  deps: PrepareTurnDeps,
  args: { turnId: string },
): Promise<Result<PreparedTurn, PrepareTurnError>> {
  const { turn, inputs } = await deps.runInTx(async (tx) => ({
    turn: await deps.agentStore.getTurn(tx, args.turnId),
    inputs: await deps.agentStore.getTurnInputs(tx, args.turnId),
  }));
  if (turn === undefined) throw new Error(`prepareTurn: no turn ${args.turnId}`);
  return match(turn)
    .returnType<Promise<Result<PreparedTurn, PrepareTurnError>>>()
    .with({ status: "failed" }, async () => ok({ kind: "turn_failed" }))
    .with({ status: "completed" }, () => {
      // A turn completes only through `persistTurn`, after its preparation.
      throw new Error(`prepareTurn: turn ${turn.id} is completed`);
    })
    .with({ status: "open" }, async (open) => {
      if (inputs !== undefined) return ok({ kind: "prepared", voice: inputs.voiceMode });
      const built = await buildTurnInputs(deps, { turn: open });
      return built.asyncMap(async (b) =>
        match(b)
          .returnType<Promise<PreparedTurn>>()
          .with({ kind: "turn_failed" }, async () => ({ kind: "turn_failed" }))
          .with({ kind: "built" }, async ({ inputs: frozen }) => {
            const stored = await deps.runInTx((tx) =>
              deps.agentStore.insertOrRecoverTurnInputs(tx, open.id, frozen),
            );
            return { kind: "prepared", voice: stored.voiceMode };
          })
          .exhaustive(),
      );
    })
    .exhaustive();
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
 * on the same row. A provider failure is its kind; anything else throws.
 */
export async function buildTurnInputs(
  deps: PrepareTurnDeps,
  args: { turn: Extract<Turn, { status: "open" }> },
): Promise<Result<BuiltTurn, PrepareTurnError>> {
  try {
    return await build(
      { ...deps, resolveProvider: classifyingResolver(deps.resolveProvider) },
      args.turn,
      logger.child({ turnId: args.turn.id, conversationId: args.turn.conversationId }),
    );
  } catch (error) {
    if (error instanceof ProviderFailure) return err({ kind: error.kind });
    throw error;
  }
}

async function build(
  deps: PrepareTurnDeps,
  turn: Extract<Turn, { status: "open" }>,
  turnLogger: Logger,
): Promise<Result<BuiltTurn, PrepareTurnError>> {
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
  const snapshot = {
    profileId: conversation.profileId,
    model: profile.model,
    summarizationModel: profile.summarizationModel ?? profile.model,
  };
  const voiceBundle = classifyingVoice(await deps.voiceResolver?.());

  const recorded = await recordUserRow(deps, {
    turn,
    inboundMessages,
    voiceBundle,
    snapshot,
  });
  if (recorded.isErr()) {
    // No speech-to-text configured is the operator's to fix, as a route's credentials are.
    return match(recorded.error)
      .returnType<Result<BuiltTurn, PrepareTurnError>>()
      .with({ kind: "turn_settled" }, () => ok({ kind: "turn_failed" }))
      .with({ kind: "no_stt" }, () => err({ kind: "auth" }))
      .exhaustive();
  }
  const { userMessageId, substitutedMessages } = recorded.value;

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

  const { frozen, turnModel, view, compacted, finalized } = await prepareTurnView(
    INLINE,
    INLINE.run,
    deps,
    {
      conversationId,
      runId: turn.executionKey,
      conversation,
      snapshot,
      routing: turnRouting(
        turn.batchSource,
        inboundMessages.map((row) => row.id),
      ),
      voiceBundle,
      lastInboundContent: inboundMessages.at(-1)?.content ?? "",
      substitutedMessages,
      transcript,
      turnLogger,
    },
  );

  const { storedCutoff } = compacted;
  const { storedSummary, epoch } = await deps.runInTx(async (tx) => ({
    storedSummary:
      storedCutoff === null
        ? undefined
        : await deps.agentStore.getSummaryThrough(tx, conversationId, storedCutoff),
    epoch: await deps.agentStore.findSystemPromptSnapshot(
      tx,
      conversationId,
      finalized.epoch.openedBy,
    ),
  }));
  if (epoch === undefined) throw new Error("prepareTurn: the turn's epoch has no snapshot row");
  const { attachments, compaction, ...modelLimits } = turnModel.limits;
  if (attachments === undefined || compaction === undefined) {
    throw new Error(
      "prepareTurn: the turn's frozen limits carry no attachment or compaction policy",
    );
  }

  return ok({
    kind: "built",
    inputs: {
      snapshot,
      toolTable: frozen.systemPromptArgs.toolTable,
      voiceMode: frozen.voiceMode,
      coreMemoryScope: frozen.coreMemoryScope,
      limits: { ...modelLimits, attachments, compaction },
      lastTokens: compacted.lastTokens,
      pins: {
        compactionCutoff: storedCutoff ?? summaryCutoff,
        attachmentCutoff: view.cutoff.cutoff,
        systemPromptSnapshotId: epoch.id,
        viewRewrite: viewRewriteOf({
          rewrite: compacted.rewrite,
          messageIds: history.messageIds,
          storedSummary: storedSummary?.summary ?? null,
        }),
      },
    },
    transcript: finalized.transcript,
  });
}

/**
 * The turn's user row, written once: a turn that has one skips transcription
 * and arrival, and reads its batch without transcripts, which only the recall
 * query reads.
 */
async function recordUserRow(
  deps: PrepareTurnDeps,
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
    maxInboundId: batchCursors(inboundMessages).maxInboundId,
    substitutedMessages,
  });
  return written.map(({ userMessageId }) => ({ userMessageId, substitutedMessages }));
}
