/**
 * `prepareStageTurn` (design/stage-workflow.md → Activities): a stage turn's
 * user row, the view its requests send and its frozen inputs, settled as
 * `prepareTurn` settles a chat turn's. The view has a prefix of its own: the
 * stage's narrowed tools and the system prompt over them, pinned `own`, with
 * no epoch, no recall, no voice and an attachment cutoff fixed from none
 * (design/prompt-caching.md → source (d) → Stage turns).
 */

import type { Result } from "neverthrow";
import * as R from "remeda";
import type { Transactor } from "../../db/index.js";
import type { ContentBlock, ToolDefinition } from "../../llm/types.js";
import type { TransportStore } from "../../transport/store/index.js";
import { type FixedCutoff, fixAttachmentCutoff } from "../attachments/attachment-cutoff.js";
import type { AttachmentReader } from "../attachments/attachment-reader.js";
import { renderStoredMessages } from "../attachments/render-stored-content.js";
import { loadConversationContext } from "../conversation/load-conversation-context.js";
import { loadTurnHistoryUnder, type TurnHistory } from "../conversation/load-turn-history.js";
import { storeTurnContext } from "../conversation/store-turn-context.js";
import { loadCoreMemoryScope } from "../core-memory/load-core-memory-scope.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import { type CompactedTurn, compactTurn } from "../handle-message/compact-turn.js";
import {
  buildLiveToolCatalog,
  type LiveToolCatalogDeps,
} from "../handle-message/live-tool-catalog.js";
import type { ProviderFailureKind } from "../handle-message/provider-failure.js";
import { requestClass } from "../handle-message/request-class.js";
import { resolveTurnModel, type TurnModel } from "../handle-message/resolve-turn-model.js";
import {
  attemptBuild,
  type BuildAttempt,
  type BuildInputs,
  type BuildOutcome,
  type BuiltTurn,
  settleTurnInputs,
  silentDelivery,
} from "../handle-message/settle-turn-inputs.js";
import type { PrepareTurnArgs } from "../handle-message/turn-activities.js";
import { viewRewriteOf } from "../handle-message/view-rewrite.js";
import type { PromptSource } from "../prompt.js";
import type { AgentStore, Profile } from "../store/index.js";
import type { FrozenTurnInputsValue } from "../store/schema.js";
import type { Turn } from "../store/turns.js";
import { refOriginals } from "../stored-content.js";
import { stripThinkingBefore } from "../system-prompt-snapshot.js";
import type { ToolRegistry } from "../tools.js";
import { openTranscript } from "../transcript.js";
import { recordTurnUserMessage } from "../turn/record-turn-user-message.js";
import { refusalsOf, turnAuthorityOf } from "../turn-authority.js";
import {
  findTurnContext,
  NO_CORE_MEMORY_UPDATES,
  renderTurnContext,
  replaceTurnContext,
  type TurnContextAuthority,
  withTurnContext,
} from "../turn-context.js";
import { bindFrozenTools, freezeToolTable } from "../turn-tools.js";
import type { PreparedStageTurn } from "./stage-activities.js";
import { buildStagePrompt } from "./stage-prompt.js";
import { restrictToStage } from "./stage-tools.js";
import type { PipelineRunStore } from "./store/index.js";
import type { StageRunStore } from "./store/stage-runs.js";
import type { Stage } from "./types.js";

export interface PrepareStageTurnDeps extends Omit<LiveToolCatalogDeps, "agentStore"> {
  runInTx: Transactor;
  agentStore: AgentStore;
  transportStore: Pick<
    TransportStore,
    "getActiveChannelTypes" | "listRejectedAttachmentOriginals" | "rejectAttachmentOriginals"
  >;
  runStore: Pick<PipelineRunStore, "getRunWithDefinition">;
  stageRuns: Pick<StageRunStore, "findRunNamingTurn">;
  promptSource: PromptSource;
  attachmentReader: AttachmentReader;
  userTimezone: string;
}

type OpenTurn = Extract<Turn, { status: "open" }>;

export async function prepareStageTurn(
  deps: PrepareStageTurnDeps,
  args: PrepareTurnArgs,
): Promise<Result<PreparedStageTurn, { kind: ProviderFailureKind }>> {
  const settled = await settleTurnInputs(deps, args, stageBuild(deps));
  return settled.map(({ kind }) => ({ kind }));
}

/**
 * Write an open stage turn's user row and settle its view, as
 * {@link prepareStageTurn} does before it freezes the inputs this returns.
 *
 * @public The view's tests compare its transcript with the rebuild and with
 * the requests a stage's loop sends.
 */
export function buildStageTurnInputs(
  deps: PrepareStageTurnDeps,
  args: { turn: OpenTurn },
): Promise<Result<BuiltTurn, { kind: ProviderFailureKind }>> {
  return attemptBuild(deps, args.turn, stageBuild(deps));
}

function stageBuild(deps: PrepareStageTurnDeps): BuildInputs {
  return (turn, attempt) =>
    build(
      { ...deps, agentStore: attempt.agentStore, resolveProvider: attempt.resolveProvider },
      attempt,
      turn,
    );
}

async function build(
  deps: PrepareStageTurnDeps,
  attempt: BuildAttempt,
  turn: OpenTurn,
): Promise<BuildOutcome> {
  const { conversationId } = turn;
  const { stage, prompt, userId, profile } = await loadStage(deps, turn);
  const snapshot = {
    profileId: profile.id,
    model: profile.model,
    summarizationModel: profile.summarizationModel ?? profile.model,
  };
  const recorded = await recordPrompt(deps, turn, prompt, snapshot);
  if (recorded.isErr()) return { kind: "turn_failed" };
  const { userMessageId } = recorded.value;

  const { history, summaryCutoff } = await loadTurnHistoryUnder(deps, {
    conversationId,
    turnRow: { kind: "message", id: userMessageId },
    summary: { kind: "latest" },
    // The context an earlier attempt stored is put back once the view is
    // compacted: the row reads as that attempt read it.
    turnRowContext: "omitted",
  });
  const own = ownRow(history);

  const coreMemoryScope = await loadCoreMemoryScope(deps, { userId, profile });
  const { toolTable, turnTools } = await freezeTools(deps, {
    userId,
    profile,
    coreMemoryScope,
    stage,
  });
  const toolDefs = turnTools.definitions();
  const system = await assemblePrompt(deps, { userId, profile, coreMemoryScope, toolDefs });
  const turnModel = await resolveTurnModel(attempt.steps.run, deps.resolveProvider, snapshot.model);
  const { limits } = turnModel;
  if (limits.attachments === undefined || limits.compaction === undefined) {
    throw new Error("prepareStageTurn: fresh limits carry no attachment or compaction policy");
  }

  const contextInput = stageTurnContext(
    own.createdAt,
    deps.userTimezone,
    refusalsOf(turnAuthorityOf(turn), turnTools),
  );
  const provisional = renderTurnContext({
    ...contextInput,
    context: { ...contextInput.context, channelTypes: [], announcedCoreMemoryBlocks: [] },
  });
  const view = await renderStageView(deps, { history, own, turnModel, provisional });
  const compacted = await compactTurn(
    attempt.steps.run,
    { ...deps, ...attempt.compaction },
    {
      conversationId,
      turnModel,
      summarizationModel: snapshot.summarizationModel,
      system,
      messages: view.messages,
      toolDefs,
      messageIds: history.messageIds,
      storedMessages: history.messages,
      attachmentCutoff: view.attachmentCutoff,
      newContentChars: prompt.length + provisional.length,
      forkSite: requestClass("pipeline").forkSite,
      delivery: silentDelivery(false),
      turnLogger: attempt.turnLogger,
    },
  );
  // Compaction swallows a failed count or resolution into truncation; the turn
  // fails with it instead.
  if (attempt.fence.superseded()) return { kind: "superseded" };
  if (attempt.failures.first() !== null) return { kind: "provider_failed" };

  const position = findTurnContext(compacted.view.messages, provisional);
  if (position === -1) throw new Error("compaction dropped the stage's own message");
  const rendered = await storeTurnContext(deps, {
    ...contextInput,
    messageId: userMessageId,
    context: {
      ...contextInput.context,
      channelTypes: [
        ...(await deps.runInTx((tx) =>
          deps.transportStore.getActiveChannelTypes(tx, conversationId),
        )),
      ],
    },
  });

  return {
    kind: "built",
    inputs: {
      snapshot,
      toolTable,
      voiceMode: false,
      coreMemoryScope,
      limits: { ...limits, attachments: limits.attachments, compaction: limits.compaction },
      lastTokens: compacted.lastTokens,
      pins: {
        compactionCutoff: compacted.storedCutoff ?? summaryCutoff,
        attachmentCutoff: view.attachmentCutoff,
        prompt: { kind: "own", rendered: system },
        viewRewrite: await rewriteOf(deps, conversationId, history, compacted),
      },
    },
    transcript: openTranscript(
      { system, tools: toolDefs, epoch: "opened" },
      {
        ...compacted.view,
        messages: replaceTurnContext(compacted.view.messages, position, rendered),
      },
      attempt.turnLogger,
    ),
    sentOriginals: R.unique(history.messages.flatMap(({ content }) => refOriginals(content))),
  };
}

/** The turn's stage and prompt, by the run whose checkpoint names the turn, and its profile. */
async function loadStage(
  deps: PrepareStageTurnDeps,
  turn: OpenTurn,
): Promise<{ stage: Stage; prompt: string; userId: string; profile: Profile }> {
  const { conversation, profile, loaded } = await deps.runInTx(async (tx) => {
    const conv = await deps.agentStore.getConversation(tx, turn.conversationId);
    const run = await deps.stageRuns.findRunNamingTurn(tx, {
      turnId: turn.id,
      conversationId: turn.conversationId,
    });
    return {
      conversation: conv,
      profile: conv && (await deps.agentStore.getProfile(tx, conv.profileId)),
      loaded: run && (await deps.runStore.getRunWithDefinition(tx, run.runId)),
    };
  });
  if (conversation === undefined || profile === undefined) {
    throw new Error(`prepareStageTurn: turn ${turn.id} has no conversation or profile`);
  }
  // The turn's open wrote its run's checkpoint, which names it while it is held.
  if (loaded === undefined) throw new Error(`prepareStageTurn: no run names turn ${turn.id}`);
  const definition = loaded.definition.compiled;
  const stage = definition.stages[loaded.run.stageIndex];
  if (stage === undefined) {
    throw new Error(`run ${loaded.run.id}: no stage ${loaded.run.stageIndex}`);
  }
  return {
    stage,
    prompt: buildStagePrompt({ definition, stage, stageOutputs: loaded.run.stageOutputs }),
    userId: conversation.userId,
    profile,
  };
}

/** The turn's user row, the stage's prompt, written once. */
function recordPrompt(
  deps: PrepareStageTurnDeps,
  turn: OpenTurn,
  prompt: string,
  stamp: { profileId: string; model: string },
): ReturnType<typeof recordTurnUserMessage> {
  const [inboundId] = turn.inboundIds;
  if (inboundId === undefined) throw new Error(`turn ${turn.id}: no prompt row`);
  return recordTurnUserMessage(
    { runInTx: deps.runInTx, turnStore: deps.agentStore, transcriptStore: deps.agentStore },
    {
      conversationId: turn.conversationId,
      turnId: turn.id,
      generation: turn.pauses,
      row: {
        content: prompt,
        profileId: stamp.profileId,
        model: stamp.model,
        lastInboundMessageId: inboundId,
      },
    },
  );
}

/** The profile's tools narrowed to the stage's, as the frozen table offers them. */
async function freezeTools(
  deps: PrepareStageTurnDeps,
  args: { userId: string; profile: Profile; coreMemoryScope: CoreMemoryScope; stage: Stage },
): Promise<{ toolTable: FrozenTurnInputsValue["toolTable"]; turnTools: ToolRegistry }> {
  const live = restrictToStage(
    await buildLiveToolCatalog(deps, {
      userId: args.userId,
      profileId: args.profile.id,
      coreMemoryScope: args.coreMemoryScope,
      toolSetGlobs: args.profile.toolSet,
    }),
    args.stage.tools,
  );
  const toolTable = freezeToolTable(live);
  return { toolTable, turnTools: bindFrozenTools(toolTable, live) };
}

async function assemblePrompt(
  deps: PrepareStageTurnDeps,
  args: {
    userId: string;
    profile: Profile;
    coreMemoryScope: CoreMemoryScope;
    toolDefs: ToolDefinition[];
  },
): Promise<string> {
  const { rules, coreMemory } = await loadConversationContext(deps, args);
  return deps.promptSource.assemble({
    profile: args.profile,
    rules,
    coreMemory,
    toolDefinitions: args.toolDefs,
  });
}

interface OwnRow {
  index: number;
  createdAt: string;
}

function ownRow({ turn, messageIds }: TurnHistory): OwnRow {
  if (turn === null) throw new Error("prepareStageTurn: the history named no turn row");
  const index = messageIds.lastIndexOf(turn.id);
  if (index === -1) throw new Error(`stage prompt ${turn.id} is missing from the turn's history`);
  return { index, createdAt: turn.createdAt };
}

/**
 * What a stage's turn context says: the time, the stage as the turn's source
 * with the tools it is refused, and a text reply. It announces no core memory.
 */
function stageTurnContext(
  promptCreatedAt: string,
  timezone: string,
  authority: TurnContextAuthority,
) {
  return {
    handledAt: new Date(promptCreatedAt),
    timezone,
    context: { recalledMemories: [], voiceMode: false, authority },
    coreMemoryUpdates: NO_CORE_MEMORY_UPDATES,
  };
}

/**
 * The history as sent, its own row led by the provisional context. An
 * advanced cutoff shows placeholders earlier requests didn't, so the thinking
 * before the own row goes with it.
 */
async function renderStageView(
  deps: Pick<PrepareStageTurnDeps, "attachmentReader">,
  args: { history: TurnHistory; own: OwnRow; turnModel: TurnModel; provisional: string },
) {
  const { history, own, turnModel } = args;
  const fixed: FixedCutoff =
    turnModel.attachmentBudget === null
      ? { kind: "kept", cutoff: null }
      : fixAttachmentCutoff({
          messages: history.messages,
          messageIds: history.messageIds,
          end: own.index,
          current: null,
          budget: turnModel.attachmentBudget,
          extra: { bytes: 0, images: 0 },
        });
  const rows = await renderStoredMessages(
    history.messages,
    history.messageIds,
    deps.attachmentReader,
    fixed.cutoff,
  );
  const rendered = fixed.kind === "advanced" ? stripThinkingBefore(rows, own.index) : rows;
  const row = rendered[own.index];
  if (row === undefined) throw new Error("prepareStageTurn: the stage prompt did not render");
  return {
    messages: rendered.with(own.index, withTurnContext<ContentBlock>(row, args.provisional)),
    attachmentCutoff: fixed.cutoff,
  };
}

/** What compaction did that the rows under the pins don't render. */
async function rewriteOf(
  deps: Pick<PrepareStageTurnDeps, "runInTx" | "agentStore">,
  conversationId: string,
  history: TurnHistory,
  { storedCutoff, rewrite }: CompactedTurn,
): Promise<FrozenTurnInputsValue["pins"]["viewRewrite"]> {
  const stored =
    storedCutoff === null
      ? undefined
      : await deps.runInTx((tx) =>
          deps.agentStore.getSummaryThrough(tx, conversationId, storedCutoff),
        );
  return viewRewriteOf({
    rewrite,
    messageIds: history.messageIds,
    storedSummary: stored?.summary ?? null,
  });
}
