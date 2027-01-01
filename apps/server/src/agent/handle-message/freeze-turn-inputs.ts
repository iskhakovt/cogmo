import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { ToolDefinition } from "../../llm/types.js";
import type { DeliveryRouter, RoutingContext } from "../../transport/delivery-router.js";
import type { TransportStore } from "../../transport/store/index.js";
import { resolveVoiceMode } from "../../voice/mode.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import { type InboundContent, isVoiceContent } from "../conversation/inbound-content.js";
import { type LoadedSystemPrompt, loadSystemPrompt } from "../conversation/load-system-prompt.js";
import type {
  RenderSystemPromptArgs,
  SystemPromptDeps,
} from "../conversation/render-system-prompt.js";
import type { StoreTurnContextDeps } from "../conversation/store-turn-context.js";
import { loadCoreMemoryScope } from "../core-memory/load-core-memory-scope.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import { buildLiveToolCatalog, type LiveToolCatalogDeps } from "../live-tool-catalog.js";
import type { StageTool } from "../pipeline/stage-tool-list.js";
import { stageToolsOf } from "../pipeline/stage-tools.js";
import type { PromptSource } from "../prompt.js";
import type { AgentStore, Profile, VoiceMode } from "../store/index.js";
import { NO_PROFILE_TOOLS } from "../tool-matchers.js";
import type { ToolRegistry } from "../tools.js";
import { bindFrozenTools, freezeToolTable } from "../turn-tools.js";

export interface FreezeTurnInputsDeps extends LiveToolCatalogDeps {
  runInTx: Transactor;
  agentStore: AgentStore;
  transportStore: TransportStore;
  promptSource: PromptSource;
  /** Read for the reply targets' voice capability only: preparation opens no stream. */
  deliveryRouter: Pick<DeliveryRouter, "resolveReplyTargets">;
}

export interface FreezeTurnInputsArgs {
  conversationId: string;
  userId: string;
  profileId: string;
  conversation: { isPrivate: boolean; voiceMode: VoiceMode | null };
  routing: RoutingContext["routing"];
  voiceBundle: VoiceBundle | undefined;
  /** The batch's most recent inbound: the voice decision mirrors its modality. */
  lastInboundContent: InboundContent;
  /**
   * The voice decision the turn's stored turn context already records, which
   * the turn keeps; null to decide it here.
   */
  recordedVoiceMode: boolean | null;
}

/** The system prompt's render arguments, which an epoch the turn opens renders from again. */
export type TurnSystemPromptArgs = RenderSystemPromptArgs & { conversationId: string };

export interface FrozenTurnInputs {
  profile: Profile | undefined;
  coreMemoryScope: CoreMemoryScope;
  /** Whether the reply goes out as voice too. */
  voiceMode: boolean;
  /** The frozen tool table bound to the live handlers. */
  turnTools: ToolRegistry;
  toolDefs: ToolDefinition[];
  /** The turn's tools a pipeline stage may use, by name. */
  stageTools: ReadonlyArray<StageTool>;
  systemPromptDeps: SystemPromptDeps & StoreTurnContextDeps;
  systemPromptArgs: TurnSystemPromptArgs;
  loadedSystemPrompt: LoadedSystemPrompt;
}

/**
 * Resolve what the turn freezes: the core-memory scope, the voice decision
 * and the tool table, and load the system prompt rendered from them.
 */
export async function freezeTurnInputs(
  deps: FreezeTurnInputsDeps,
  args: FreezeTurnInputsArgs,
): Promise<FrozenTurnInputs> {
  const { agentStore } = deps;
  const { conversationId, userId, profileId, conversation, voiceBundle } = args;

  // One read for the voice decision here and, after it, the turn's auto-recall
  // gate and Service (`memoryScope` ACL). `model` comes from the turn's
  // snapshot instead, so one turn is one (profileId, model) stamp.
  const profile = await deps.runInTx((tx) => agentStore.getProfile(tx, profileId));

  const coreMemoryScope = await loadCoreMemoryScope(
    { runInTx: deps.runInTx, agentStore },
    { userId, profile },
  );

  const replyTargets = await deps.deliveryRouter.resolveReplyTargets({
    conversationId,
    isPrivate: conversation.isPrivate,
    routing: args.routing,
  });

  const liveTools = await buildLiveToolCatalog(deps, {
    userId,
    profileId,
    coreMemoryScope,
    profile: profile ?? NO_PROFILE_TOOLS,
  });

  // Decision gates: adapter capability, TTS provider configured,
  // conversation override (NULL = follow profile default), profile
  // mode, modality of the most recent inbound. See design/voice.md.
  const voiceMode =
    args.recordedVoiceMode ??
    resolveVoiceMode({
      adapterSupportsVoice: replyTargets.some((target) => target.voice),
      voiceConfigPresent: voiceBundle !== undefined,
      conversationMode: conversation.voiceMode,
      profileMode: profile?.voiceMode ?? "auto",
      // Inspect ONLY the most recent inbound message in the debounced
      // batch — the user's latest intent. If the batch is [voice, text]
      // (user dictated, then typed a follow-up), they're at the keyboard
      // now and shouldn't get a voice reply just because the batch
      // started with voice. Symmetrically, [text, voice] correctly
      // mirrors voice. A forwarded voice note isn't the user speaking.
      lastInboundWasVoice: isVoiceContent(args.lastInboundContent),
    });
  const toolTable = freezeToolTable(liveTools);
  const turnTools = bindFrozenTools(toolTable, liveTools);
  const toolDefs = turnTools.definitions();

  // The system prompt as it renders now, and the conversation's current
  // epoch (design/prompt-caching.md → System Prompt Snapshot). `# Tools`
  // renders from the frozen turn inputs — the same table the loop sends
  // as `tools` — and the base prompt from the outer `profile` read.
  const systemPromptArgs: TurnSystemPromptArgs = {
    conversationId,
    userId,
    profile,
    coreMemoryScope,
    toolDefinitions: toolDefs,
    toolTable,
  };
  const systemPromptDeps: SystemPromptDeps & StoreTurnContextDeps = {
    runInTx: deps.runInTx,
    agentStore,
    promptSource: deps.promptSource,
  };
  const loadedSystemPrompt = await loadSystemPrompt(
    { ...systemPromptDeps, transportStore: deps.transportStore },
    systemPromptArgs,
    match(args.routing)
      .with({ kind: "reply" }, ({ inboundIds }) => inboundIds)
      .with({ kind: "broadcast" }, () => [])
      .exhaustive(),
  );

  return {
    profile,
    coreMemoryScope,
    voiceMode,
    turnTools,
    toolDefs,
    stageTools: stageToolsOf(turnTools, liveTools),
    systemPromptDeps,
    systemPromptArgs,
    loadedSystemPrompt,
  };
}
