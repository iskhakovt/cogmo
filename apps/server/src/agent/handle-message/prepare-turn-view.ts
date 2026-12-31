import type { Logger } from "pino";
import type { RoutingContext } from "../../transport/delivery-router.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import type { InboundContent } from "../conversation/inbound-content.js";
import { speakerOrigin } from "../memory-tags.js";
import type { Service } from "../service.js";
import type { TurnBatchSource } from "../store/turns.js";
import type { StoredContent } from "../stored-content.js";
import type { PrefixViolationPolicy } from "../transcript-head.js";
import { refusalsOf, turnAuthorityOf } from "../turn-authority.js";
import type { AdmittedConversation, TurnSnapshot } from "./admit-turn.js";
import { assembleTurnContext } from "./assemble-turn-context.js";
import { buildChatTurnService, type ChatTurnServiceDeps } from "./chat-turn-service.js";
import { checkTurnHead } from "./check-turn-head.js";
import { type CompactedTurn, type CompactTurnDeps, compactTurn } from "./compact-turn.js";
import { type FinalizedTurnContext, finalizeTurnContext } from "./finalize-turn-context.js";
import {
  type FreezeTurnInputsDeps,
  type FrozenTurnInputs,
  freezeTurnInputs,
} from "./freeze-turn-inputs.js";
import type { SubstitutedInbound } from "./inbound-batch.js";
import type { TurnTranscript } from "./load-turn-transcript.js";
import { renderTurnView, type TurnView } from "./render-turn-view.js";
import { requestClass } from "./request-class.js";
import { resolveTurnModel, type TurnModel } from "./resolve-turn-model.js";

export interface PrepareTurnViewDeps extends FreezeTurnInputsDeps, ChatTurnServiceDeps {
  attachmentReader: AttachmentReader;
  /** Whether auto-recall is worth trying; false while recall is known to be down. */
  recallAvailable: () => boolean;
  prefixViolation: PrefixViolationPolicy;
  viewCount: CompactTurnDeps["viewCount"];
  shouldSummarize: CompactTurnDeps["shouldSummarize"];
  abandoned: CompactTurnDeps["abandoned"];
  isStop: CompactTurnDeps["isStop"];
}

export interface PrepareTurnViewArgs {
  conversationId: string;
  turnId: string;
  conversation: Pick<AdmittedConversation, "userId" | "profileId" | "isPrivate" | "voiceMode">;
  snapshot: TurnSnapshot;
  batchSource: TurnBatchSource;
  routing: RoutingContext["routing"];
  voiceBundle: VoiceBundle | undefined;
  /** The batch's most recent inbound: the voice decision mirrors its modality. */
  lastInboundContent: InboundContent;
  /** The voice decision the turn's stored turn context records; null to decide it. */
  recordedVoiceMode: boolean | null;
  substitutedMessages: ReadonlyArray<SubstitutedInbound>;
  /** The rows the turn loaded, its own row among them. */
  transcript: TurnTranscript;
  turnLogger: Logger;
}

export interface PreparedTurnView {
  frozen: FrozenTurnInputs;
  service: Service;
  turnModel: TurnModel;
  /** The loaded history as sent, before compaction. */
  view: TurnView;
  compacted: CompactedTurn;
  /**
   * Settle the epoch and the stored turn context over the compacted view, and
   * open the turn's transcript (`finalizeTurnContext`). Called once,
   * after the caller has looked at the compaction.
   */
  finalize: () => Promise<FinalizedTurnContext>;
}

/**
 * Settle what a turn sends before its first request: the frozen inputs, the
 * model and its limits, the history rendered and head-checked, the turn
 * context and compaction, then, through `finalize`, the epoch with the stored
 * turn context, ending in the turn's opened transcript.
 */
export async function prepareTurnView(
  deps: PrepareTurnViewDeps,
  args: PrepareTurnViewArgs,
): Promise<PreparedTurnView> {
  const { conversationId, conversation, snapshot, transcript, turnLogger } = args;
  const { userId, profileId } = conversation;

  const frozen = await freezeTurnInputs(deps, {
    conversationId,
    userId,
    profileId,
    conversation,
    routing: args.routing,
    voiceBundle: args.voiceBundle,
    lastInboundContent: args.lastInboundContent,
    recordedVoiceMode: args.recordedVoiceMode,
  });
  const { profile, coreMemoryScope, loadedSystemPrompt } = frozen;
  // The turn was recorded under the profile as its user row was written. One
  // of another class since brings that class's core memory into the turn, whose
  // words then have no one origin.
  await deps.runInTx((tx) =>
    deps.agentStore.confirmTurnOrigin(tx, args.turnId, speakerOrigin(profile, userId)),
  );
  const authority = refusalsOf(turnAuthorityOf(args), frozen.turnTools);

  const service = await buildChatTurnService(deps, {
    batchSource: args.batchSource,
    conversationId,
    userId,
    profileId,
    profile,
    coreMemoryScope,
    model: snapshot.model,
    stageTools: frozen.stageTools,
    userMessageId: transcript.turn.id,
    retainWriter: deps.runInTx,
  });

  // Ahead of the view, whose attachment cutoff reads the route's frozen limits.
  const turnModel = await resolveTurnModel(deps.resolveProvider, snapshot.model);

  const view = await renderTurnView(deps, {
    transcript,
    turnModel,
    snapshot: loadedSystemPrompt.snapshot,
  });

  const head = checkTurnHead({
    transcript,
    view,
    snapshot: loadedSystemPrompt.snapshot,
    toolDefs: frozen.toolDefs,
    policy: deps.prefixViolation,
  });

  // Read ahead of compaction, which counts them.
  const skillResults = await deps.runInTx((tx) =>
    deps.agentStore.listUnshownSkillResults(tx, {
      conversationId,
      turnRowId: transcript.turn.id,
      profileId,
    }),
  );

  const context = await assembleTurnContext(service, {
    userId,
    autoRecallMode: profile?.autoRecall ?? "heuristic",
    recallAvailable: deps.recallAvailable(),
    substitutedMessages: args.substitutedMessages,
    transcript,
    view,
    loadedSystemPrompt,
    head,
    voiceMode: frozen.voiceMode,
    authority,
    coreMemoryScope,
    skillResults,
    timezone: deps.userTimezone,
    turnLogger,
  });

  const compacted = await compactTurn(deps, {
    conversationId,
    turnModel,
    summarizationModel: snapshot.summarizationModel,
    system: context.continuing?.rendered ?? loadedSystemPrompt.rendered,
    messages: context.messages,
    toolDefs: frozen.toolDefs,
    messageIds: transcript.history.messageIds,
    storedMessages: transcript.history.messages,
    attachmentCutoff: view.cutoff.cutoff,
    newContentChars:
      storedChars(transcript.history.messages[view.turnIndex]?.content ?? "") +
      context.provisionalTurnContext.length,
    forkSite: requestClass(args.batchSource).forkSite,
    turnLogger,
  });

  const finalize = () =>
    finalizeTurnContext(frozen.systemPromptDeps, {
      compacted: compacted.view,
      provisionalTurnContext: context.provisionalTurnContext,
      transcript,
      view,
      continuing: context.continuing,
      storedCutoff: compacted.storedCutoff,
      rewroteView: compacted.rewroteView,
      loadedSystemPrompt,
      head,
      toolDefs: frozen.toolDefs,
      systemPromptArgs: frozen.systemPromptArgs,
      recall: context.recall,
      handledAt: context.handledAt,
      voiceMode: frozen.voiceMode,
      authority,
      coreMemoryScope,
      skillResults,
      timezone: deps.userTimezone,
      turnLogger,
    });

  return { frozen, service, turnModel, view, compacted, finalize };
}

/** A stored row's size in characters, as the compaction estimate reads new content. */
function storedChars(content: StoredContent): number {
  return typeof content === "string" ? content.length : JSON.stringify(content).length;
}
