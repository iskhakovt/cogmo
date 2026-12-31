/**
 * The agent domain's stores, one per aggregate, and `AgentStore`: their
 * composition, for callers that span several.
 */

import { type CompartmentStore, DrizzleCompartmentStore } from "./compartments.js";
import { type ConversationStore, DrizzleConversationStore } from "./conversations.js";
import { type CoreMemoryStore, DrizzleCoreMemoryStore } from "./core-memory.js";
import { type CutoverStore, DrizzleCutoverStore } from "./cutovers.js";
import { DrizzleEvolutionEventStore, type EvolutionEventStore } from "./evolution-events.js";
import { DrizzleHandoverWorkStore, type HandoverWorkStore } from "./handover-work.js";
import { DrizzleImageProviderStore, type ImageProviderStore } from "./image-providers.js";
import { DrizzleLlmProviderStore, type LlmProviderStore } from "./llm-providers.js";
import { DrizzlePendingMemoryStore, type PendingMemoryStore } from "./pending-memories.js";
import { DrizzleProfileClassStore, type ProfileClassStore } from "./profile-classes.js";
import { DrizzleProfileStore, type ProfileStore } from "./profiles.js";
import {
  DrizzleScheduledTaskFireStore,
  type ScheduledTaskFireStore,
} from "./scheduled-task-fires.js";
import { DrizzleScheduledTaskStore, type ScheduledTaskStore } from "./scheduled-tasks.js";
import { DrizzleSteeringRuleStore, type SteeringRuleStore } from "./steering-rules.js";
import { DrizzleSubAgentStore, type SubAgentStore } from "./sub-agents.js";
import { DrizzleTranscriptStore, type TranscriptStore } from "./transcript.js";
import { DrizzleTurnInputStore, type TurnInputStore } from "./turn-inputs.js";
import { DrizzleTurnIterationStore, type TurnIterationStore } from "./turn-iterations.js";
import { DrizzleTurnLivenessStore, type TurnLivenessStore } from "./turn-liveness.js";
import { DrizzleTurnObservationStore, type TurnObservationStore } from "./turn-observations.js";
import { DrizzleTurnOriginStore, type TurnOriginStore } from "./turn-origins.js";
import { DrizzleTurnReconcileStore, type TurnReconcileStore } from "./turn-reconcile.js";
import { DrizzleTurnRetentionStore, type TurnRetentionStore } from "./turn-retention.js";
import { DrizzleTurnStore, type TurnStore } from "./turns.js";
import { DrizzleUserStore, type UserStore } from "./users.js";
import { DrizzleVoiceConfigStore, type VoiceConfigStore } from "./voice-config.js";

export * from "./compartments.js";
export * from "./conversations.js";
export * from "./core-memory.js";
export * from "./cutovers.js";
export * from "./evolution-events.js";
export * from "./image-providers.js";
export * from "./llm-providers.js";
export * from "./pending-memories.js";
export * from "./profile-classes.js";
export * from "./profiles.js";
export * from "./scheduled-task-fires.js";
export * from "./scheduled-tasks.js";
export * from "./steering-rules.js";
export * from "./sub-agents.js";
export * from "./transcript.js";
export * from "./turn-inputs.js";
export * from "./turn-iterations.js";
export * from "./turn-liveness.js";
export * from "./turn-observations.js";
export * from "./turn-origins.js";
export * from "./turn-reconcile.js";
export * from "./turn-retention.js";
export * from "./turns.js";
export * from "./users.js";
export * from "./voice-config.js";

/** Every agent-domain store. Depend on the narrow one a caller uses. */
export interface AgentStore
  extends UserStore,
    ProfileStore,
    ProfileClassStore,
    CompartmentStore,
    CoreMemoryStore,
    ConversationStore,
    TranscriptStore,
    SteeringRuleStore,
    PendingMemoryStore,
    ScheduledTaskStore,
    ScheduledTaskFireStore,
    EvolutionEventStore,
    LlmProviderStore,
    ImageProviderStore,
    SubAgentStore,
    VoiceConfigStore,
    TurnObservationStore,
    TurnOriginStore,
    TurnStore,
    TurnInputStore,
    TurnIterationStore,
    CutoverStore,
    HandoverWorkStore,
    TurnLivenessStore,
    TurnReconcileStore,
    TurnRetentionStore {}

/** `AgentStore` over the per-aggregate Drizzle stores, each method delegating to its own. */
export class DrizzleAgentStore implements AgentStore {
  readonly #users = new DrizzleUserStore();
  readonly #profiles = new DrizzleProfileStore();
  readonly #profileClasses = new DrizzleProfileClassStore();
  readonly #compartments = new DrizzleCompartmentStore();
  readonly #coreMemory = new DrizzleCoreMemoryStore();
  readonly #conversations = new DrizzleConversationStore();
  readonly #transcript = new DrizzleTranscriptStore();
  readonly #steeringRules = new DrizzleSteeringRuleStore();
  readonly #pendingMemories = new DrizzlePendingMemoryStore();
  readonly #scheduledTasks = new DrizzleScheduledTaskStore();
  readonly #scheduledTaskFires = new DrizzleScheduledTaskFireStore();
  readonly #evolutionEvents = new DrizzleEvolutionEventStore();
  readonly #llmProviders = new DrizzleLlmProviderStore();
  readonly #imageProviders = new DrizzleImageProviderStore();
  readonly #subAgents = new DrizzleSubAgentStore();
  readonly #voiceConfig = new DrizzleVoiceConfigStore();
  readonly #turnObservations = new DrizzleTurnObservationStore();
  readonly #turnOrigins = new DrizzleTurnOriginStore();
  readonly #cutovers = new DrizzleCutoverStore();
  readonly #handoverWork = new DrizzleHandoverWorkStore();
  readonly #turns = new DrizzleTurnStore();
  readonly #turnLiveness = new DrizzleTurnLivenessStore();
  readonly #turnInputs = new DrizzleTurnInputStore();
  readonly #turnIterations = new DrizzleTurnIterationStore();
  readonly #turnReconcile = new DrizzleTurnReconcileStore();
  readonly #turnRetention = new DrizzleTurnRetentionStore();

  readonly createUser = this.#users.createUser.bind(this.#users);
  readonly getFirstUser = this.#users.getFirstUser.bind(this.#users);
  readonly listUsers = this.#users.listUsers.bind(this.#users);

  readonly confirmTurnOrigin = this.#turnOrigins.confirmTurnOrigin.bind(this.#turnOrigins);
  readonly recordTurnOrigin = this.#turnOrigins.recordTurnOrigin.bind(this.#turnOrigins);
  readonly getTurnOrigins = this.#turnOrigins.getTurnOrigins.bind(this.#turnOrigins);
  readonly getTurnOriginByMessage = this.#turnOrigins.getTurnOriginByMessage.bind(
    this.#turnOrigins,
  );

  readonly getProfile = this.#profiles.getProfile.bind(this.#profiles);
  readonly getDefaultProfile = this.#profiles.getDefaultProfile.bind(this.#profiles);
  readonly createProfile = this.#profiles.createProfile.bind(this.#profiles);
  readonly insertOrRecoverProfile = this.#profiles.insertOrRecoverProfile.bind(this.#profiles);
  readonly listProfiles = this.#profiles.listProfiles.bind(this.#profiles);
  readonly getProfileOwner = this.#profiles.getProfileOwner.bind(this.#profiles);
  readonly updateProfile = this.#profiles.updateProfile.bind(this.#profiles);
  readonly holdProfileMark = this.#profiles.holdProfileMark.bind(this.#profiles);
  readonly hasPrivateProfile = this.#profiles.hasPrivateProfile.bind(this.#profiles);
  readonly markProfilePrivate = this.#profiles.markProfilePrivate.bind(this.#profiles);
  readonly countProfileReferences = this.#profiles.countProfileReferences.bind(this.#profiles);
  readonly deleteProfile = this.#profiles.deleteProfile.bind(this.#profiles);
  readonly setProfileClass = this.#profiles.setProfileClass.bind(this.#profiles);

  readonly listProfileClasses = this.#profileClasses.listProfileClasses.bind(this.#profileClasses);
  readonly createProfileClass = this.#profileClasses.createProfileClass.bind(this.#profileClasses);
  readonly holdProfileClasses = this.#profileClasses.holdProfileClasses.bind(this.#profileClasses);
  readonly deleteProfileClass = this.#profileClasses.deleteProfileClass.bind(this.#profileClasses);
  readonly setProfileClassRestricted = this.#profileClasses.setProfileClassRestricted.bind(
    this.#profileClasses,
  );

  readonly listCustomCompartments = this.#compartments.listCustomCompartments.bind(
    this.#compartments,
  );
  readonly createCustomCompartment = this.#compartments.createCustomCompartment.bind(
    this.#compartments,
  );
  readonly deleteCustomCompartment = this.#compartments.deleteCustomCompartment.bind(
    this.#compartments,
  );

  readonly getCoreMemoryBlocks = this.#coreMemory.getCoreMemoryBlocks.bind(this.#coreMemory);
  readonly upsertCoreMemoryBlock = this.#coreMemory.upsertCoreMemoryBlock.bind(this.#coreMemory);
  readonly deleteCoreMemoryBlock = this.#coreMemory.deleteCoreMemoryBlock.bind(this.#coreMemory);
  readonly getCoreMemoryUpdateTimes = this.#coreMemory.getCoreMemoryUpdateTimes.bind(
    this.#coreMemory,
  );
  readonly listCoreMemoryKeys = this.#coreMemory.listCoreMemoryKeys.bind(this.#coreMemory);

  readonly createConversation = this.#conversations.createConversation.bind(this.#conversations);
  readonly getConversation = this.#conversations.getConversation.bind(this.#conversations);
  readonly writeCooldownState = this.#conversations.writeCooldownState.bind(this.#conversations);
  readonly readCooldownAt = this.#conversations.readCooldownAt.bind(this.#conversations);
  readonly clearCooldown = this.#conversations.clearCooldown.bind(this.#conversations);
  readonly setConversationVoiceMode = this.#conversations.setConversationVoiceMode.bind(
    this.#conversations,
  );
  readonly listConversationsForUser = this.#conversations.listConversationsForUser.bind(
    this.#conversations,
  );
  readonly findNewestPrivateConversation = this.#conversations.findNewestPrivateConversation.bind(
    this.#conversations,
  );
  readonly claimNewestConversation = this.#conversations.claimNewestConversation.bind(
    this.#conversations,
  );
  readonly lockNewestConversation = this.#conversations.lockNewestConversation.bind(
    this.#conversations,
  );
  readonly lockConversation = this.#conversations.lockConversation.bind(this.#conversations);
  readonly setConversationProfile = this.#conversations.setConversationProfile.bind(
    this.#conversations,
  );
  readonly setAlias = this.#conversations.setAlias.bind(this.#conversations);
  readonly findConversationByAlias = this.#conversations.findConversationByAlias.bind(
    this.#conversations,
  );
  readonly getAliasForConversation = this.#conversations.getAliasForConversation.bind(
    this.#conversations,
  );
  readonly getConversationStats = this.#conversations.getConversationStats.bind(
    this.#conversations,
  );

  readonly insertMessage = this.#transcript.insertMessage.bind(this.#transcript);
  readonly findUserMessageByInbound = this.#transcript.findUserMessageByInbound.bind(
    this.#transcript,
  );
  readonly findUserMessage = this.#transcript.findUserMessage.bind(this.#transcript);
  readonly getMessageStamp = this.#transcript.getMessageStamp.bind(this.#transcript);
  readonly getMessage = this.#transcript.getMessage.bind(this.#transcript);
  readonly insertMessages = this.#transcript.insertMessages.bind(this.#transcript);
  readonly listTurnSpeakers = this.#transcript.listTurnSpeakers.bind(this.#transcript);
  readonly getLastAssistantMessage = this.#transcript.getLastAssistantMessage.bind(
    this.#transcript,
  );
  readonly listConversationsAnsweredSince = this.#transcript.listConversationsAnsweredSince.bind(
    this.#transcript,
  );
  readonly listMessages = this.#transcript.listMessages.bind(this.#transcript);
  readonly getLatestSummary = this.#transcript.getLatestSummary.bind(this.#transcript);
  readonly getSummaryThrough = this.#transcript.getSummaryThrough.bind(this.#transcript);
  readonly insertOrRecoverTurnContext = this.#transcript.insertOrRecoverTurnContext.bind(
    this.#transcript,
  );
  readonly getTurnContext = this.#transcript.getTurnContext.bind(this.#transcript);
  readonly listTurnContexts = this.#transcript.listTurnContexts.bind(this.#transcript);
  readonly getLatestSystemPromptSnapshot = this.#transcript.getLatestSystemPromptSnapshot.bind(
    this.#transcript,
  );
  readonly findSystemPromptSnapshot = this.#transcript.findSystemPromptSnapshot.bind(
    this.#transcript,
  );
  readonly getSystemPromptSnapshot = this.#transcript.getSystemPromptSnapshot.bind(
    this.#transcript,
  );
  readonly insertOrRecoverSystemPromptSnapshot =
    this.#transcript.insertOrRecoverSystemPromptSnapshot.bind(this.#transcript);
  readonly insertOrRecoverSummary = this.#transcript.insertOrRecoverSummary.bind(this.#transcript);
  readonly getMessageCreatedAt = this.#transcript.getMessageCreatedAt.bind(this.#transcript);
  readonly listTurnMessages = this.#transcript.listTurnMessages.bind(this.#transcript);
  readonly listUserRowsAfter = this.#transcript.listUserRowsAfter.bind(this.#transcript);
  readonly findAnsweredCursorBefore = this.#transcript.findAnsweredCursorBefore.bind(
    this.#transcript,
  );
  readonly getHistoryAfter = this.#transcript.getHistoryAfter.bind(this.#transcript);
  readonly getLastMessageTimes = this.#transcript.getLastMessageTimes.bind(this.#transcript);
  readonly getLastMessageTime = this.#transcript.getLastMessageTime.bind(this.#transcript);
  readonly listUnshownSkillResults = this.#transcript.listUnshownSkillResults.bind(
    this.#transcript,
  );
  readonly markSkillResultsShown = this.#transcript.markSkillResultsShown.bind(this.#transcript);
  readonly listSkillResults = this.#transcript.listSkillResults.bind(this.#transcript);
  readonly getLastTokens = this.#transcript.getLastTokens.bind(this.#transcript);

  readonly getActiveRules = this.#steeringRules.getActiveRules.bind(this.#steeringRules);
  readonly hasChannelDefaults = this.#steeringRules.hasChannelDefaults.bind(this.#steeringRules);
  readonly insertSeedRule = this.#steeringRules.insertSeedRule.bind(this.#steeringRules);
  readonly getCorrections = this.#steeringRules.getCorrections.bind(this.#steeringRules);
  readonly getInstructionRules = this.#steeringRules.getInstructionRules.bind(this.#steeringRules);
  readonly hasInstructionRule = this.#steeringRules.hasInstructionRule.bind(this.#steeringRules);
  readonly wasRuleRetiredSince = this.#steeringRules.wasRuleRetiredSince.bind(this.#steeringRules);
  readonly upsertCorrection = this.#steeringRules.upsertCorrection.bind(this.#steeringRules);
  readonly contradictLearningRule = this.#steeringRules.contradictLearningRule.bind(
    this.#steeringRules,
  );
  readonly getMemoryRules = this.#steeringRules.getMemoryRules.bind(this.#steeringRules);
  readonly countLiveLearnedRules = this.#steeringRules.countLiveLearnedRules.bind(
    this.#steeringRules,
  );
  readonly replaceRules = this.#steeringRules.replaceRules.bind(this.#steeringRules);
  readonly setInstructionRule = this.#steeringRules.setInstructionRule.bind(this.#steeringRules);
  readonly retireRulesByText = this.#steeringRules.retireRulesByText.bind(this.#steeringRules);
  readonly listRules = this.#steeringRules.listRules.bind(this.#steeringRules);

  readonly stagePendingMemory = this.#pendingMemories.stagePendingMemory.bind(
    this.#pendingMemories,
  );
  readonly getPendingMemories = this.#pendingMemories.getPendingMemories.bind(
    this.#pendingMemories,
  );
  readonly countPendingMemories = this.#pendingMemories.countPendingMemories.bind(
    this.#pendingMemories,
  );
  readonly deletePendingMemories = this.#pendingMemories.deletePendingMemories.bind(
    this.#pendingMemories,
  );

  readonly createScheduledTask = this.#scheduledTasks.createScheduledTask.bind(
    this.#scheduledTasks,
  );
  readonly createOrRecoverScheduledTask = this.#scheduledTasks.createOrRecoverScheduledTask.bind(
    this.#scheduledTasks,
  );
  readonly getScheduledTask = this.#scheduledTasks.getScheduledTask.bind(this.#scheduledTasks);
  readonly getScheduledTaskByIdempotencyKey =
    this.#scheduledTasks.getScheduledTaskByIdempotencyKey.bind(this.#scheduledTasks);
  readonly listScheduledTasks = this.#scheduledTasks.listScheduledTasks.bind(this.#scheduledTasks);
  readonly countScheduledTasks = this.#scheduledTasks.countScheduledTasks.bind(
    this.#scheduledTasks,
  );
  readonly lockDueScheduledTasks = this.#scheduledTasks.lockDueScheduledTasks.bind(
    this.#scheduledTasks,
  );
  readonly advanceScheduledTask = this.#scheduledTasks.advanceScheduledTask.bind(
    this.#scheduledTasks,
  );
  readonly lockScheduledTask = this.#scheduledTasks.lockScheduledTask.bind(this.#scheduledTasks);
  readonly setLastDispatchedFor = this.#scheduledTasks.setLastDispatchedFor.bind(
    this.#scheduledTasks,
  );
  readonly disableScheduledTask = this.#scheduledTasks.disableScheduledTask.bind(
    this.#scheduledTasks,
  );
  readonly enableScheduledTask = this.#scheduledTasks.enableScheduledTask.bind(
    this.#scheduledTasks,
  );
  readonly deleteScheduledTask = this.#scheduledTasks.deleteScheduledTask.bind(
    this.#scheduledTasks,
  );

  readonly insertOrRecoverFire = this.#scheduledTaskFires.insertOrRecoverFire.bind(
    this.#scheduledTaskFires,
  );
  readonly findFire = this.#scheduledTaskFires.findFire.bind(this.#scheduledTaskFires);
  readonly getFire = this.#scheduledTaskFires.getFire.bind(this.#scheduledTaskFires);
  readonly claimFire = this.#scheduledTaskFires.claimFire.bind(this.#scheduledTaskFires);
  readonly skipFire = this.#scheduledTaskFires.skipFire.bind(this.#scheduledTaskFires);
  readonly expireOwedFires = this.#scheduledTaskFires.expireOwedFires.bind(
    this.#scheduledTaskFires,
  );
  readonly pruneResolvedFires = this.#scheduledTaskFires.pruneResolvedFires.bind(
    this.#scheduledTaskFires,
  );
  readonly oldestOwedFireAt = this.#scheduledTaskFires.oldestOwedFireAt.bind(
    this.#scheduledTaskFires,
  );
  readonly inspectFires = this.#scheduledTaskFires.inspectFires.bind(this.#scheduledTaskFires);

  readonly recordEvolutionEvent = this.#evolutionEvents.recordEvolutionEvent.bind(
    this.#evolutionEvents,
  );
  readonly listFireCalls = this.#evolutionEvents.listFireCalls.bind(this.#evolutionEvents);
  readonly listEvolutionEvents = this.#evolutionEvents.listEvolutionEvents.bind(
    this.#evolutionEvents,
  );
  readonly getEvolutionEvent = this.#evolutionEvents.getEvolutionEvent.bind(this.#evolutionEvents);

  readonly listUndiscoveredTurns = this.#turnObservations.listUndiscoveredTurns.bind(
    this.#turnObservations,
  );
  readonly insertTurnObservations = this.#turnObservations.insertTurnObservations.bind(
    this.#turnObservations,
  );
  readonly listOpenTurns = this.#turnObservations.listOpenTurns.bind(this.#turnObservations);
  readonly listUnreadTurnCounts = this.#turnObservations.listUnreadTurnCounts.bind(
    this.#turnObservations,
  );
  readonly getTurnObservation = this.#turnObservations.getTurnObservation.bind(
    this.#turnObservations,
  );
  readonly transitionPendingTurn = this.#turnObservations.transitionPendingTurn.bind(
    this.#turnObservations,
  );
  readonly listOwedTurns = this.#turnObservations.listOwedTurns.bind(this.#turnObservations);
  readonly applyRetainedTurns = this.#turnObservations.applyRetainedTurns.bind(
    this.#turnObservations,
  );
  readonly transitionExtractedTurn = this.#turnObservations.transitionExtractedTurn.bind(
    this.#turnObservations,
  );
  readonly releaseHeldTurns = this.#turnObservations.releaseHeldTurns.bind(this.#turnObservations);
  readonly listHeldExtractedTurns = this.#turnObservations.listHeldExtractedTurns.bind(
    this.#turnObservations,
  );
  readonly releaseHeldExtractedTurns = this.#turnObservations.releaseHeldExtractedTurns.bind(
    this.#turnObservations,
  );
  readonly recordTurnAttempt = this.#turnObservations.recordTurnAttempt.bind(
    this.#turnObservations,
  );

  readonly listDistinctUserSelectableModels =
    this.#llmProviders.listDistinctUserSelectableModels.bind(this.#llmProviders);
  readonly isModelUserSelectable = this.#llmProviders.isModelUserSelectable.bind(
    this.#llmProviders,
  );
  readonly createProvider = this.#llmProviders.createProvider.bind(this.#llmProviders);
  readonly getProvider = this.#llmProviders.getProvider.bind(this.#llmProviders);
  readonly listProviders = this.#llmProviders.listProviders.bind(this.#llmProviders);
  readonly setProviderCacheDialect = this.#llmProviders.setProviderCacheDialect.bind(
    this.#llmProviders,
  );
  readonly deleteProvider = this.#llmProviders.deleteProvider.bind(this.#llmProviders);
  readonly addModelProvider = this.#llmProviders.addModelProvider.bind(this.#llmProviders);
  readonly setModelProviderExtraBody = this.#llmProviders.setModelProviderExtraBody.bind(
    this.#llmProviders,
  );
  readonly setModelProviderEffort = this.#llmProviders.setModelProviderEffort.bind(
    this.#llmProviders,
  );
  readonly listProvidersForModel = this.#llmProviders.listProvidersForModel.bind(
    this.#llmProviders,
  );
  readonly listAllModelProviders = this.#llmProviders.listAllModelProviders.bind(
    this.#llmProviders,
  );
  readonly getNextModelProviderPosition = this.#llmProviders.getNextModelProviderPosition.bind(
    this.#llmProviders,
  );
  readonly removeModelProvidersByProvider = this.#llmProviders.removeModelProvidersByProvider.bind(
    this.#llmProviders,
  );
  readonly removeModelProvider = this.#llmProviders.removeModelProvider.bind(this.#llmProviders);
  readonly listAllModels = this.#llmProviders.listAllModels.bind(this.#llmProviders);

  readonly createImageProvider = this.#imageProviders.createImageProvider.bind(
    this.#imageProviders,
  );
  readonly getImageProvider = this.#imageProviders.getImageProvider.bind(this.#imageProviders);
  readonly findImageProviderByName = this.#imageProviders.findImageProviderByName.bind(
    this.#imageProviders,
  );
  readonly listImageProviders = this.#imageProviders.listImageProviders.bind(this.#imageProviders);
  readonly deleteImageProvider = this.#imageProviders.deleteImageProvider.bind(
    this.#imageProviders,
  );
  readonly createImageModel = this.#imageProviders.createImageModel.bind(this.#imageProviders);
  readonly upsertImageModelsByName = this.#imageProviders.upsertImageModelsByName.bind(
    this.#imageProviders,
  );
  readonly listImageModels = this.#imageProviders.listImageModels.bind(this.#imageProviders);
  readonly listImageModelsWithProvider = this.#imageProviders.listImageModelsWithProvider.bind(
    this.#imageProviders,
  );
  readonly deleteImageModel = this.#imageProviders.deleteImageModel.bind(this.#imageProviders);

  readonly listSubAgents = this.#subAgents.listSubAgents.bind(this.#subAgents);
  readonly createSubAgent = this.#subAgents.createSubAgent.bind(this.#subAgents);
  readonly deleteSubAgent = this.#subAgents.deleteSubAgent.bind(this.#subAgents);

  readonly insertOrReadCutover = this.#cutovers.insertOrReadCutover.bind(this.#cutovers);
  readonly findCurrentCutover = this.#cutovers.findCurrentCutover.bind(this.#cutovers);
  readonly findCutoverTo = this.#cutovers.findCutoverTo.bind(this.#cutovers);
  readonly supersedeCutover = this.#cutovers.supersedeCutover.bind(this.#cutovers);
  readonly insertRebuild = this.#cutovers.insertRebuild.bind(this.#cutovers);
  readonly completeCutover = this.#cutovers.completeCutover.bind(this.#cutovers);
  readonly shareCutoverStatus = this.#cutovers.shareCutoverStatus.bind(this.#cutovers);
  readonly findCutoverStop = this.#cutovers.findCutoverStop.bind(this.#cutovers);

  readonly listHeldChatTurns = this.#handoverWork.listHeldChatTurns.bind(this.#handoverWork);
  readonly listUnconsumedSettlements = this.#handoverWork.listUnconsumedSettlements.bind(
    this.#handoverWork,
  );
  readonly listWaitingCooldowns = this.#handoverWork.listWaitingCooldowns.bind(this.#handoverWork);
  readonly listOwedFires = this.#handoverWork.listOwedFires.bind(this.#handoverWork);

  readonly lockConversationForTurn = this.#turns.lockConversationForTurn.bind(this.#turns);
  readonly findTurnByExecutionKey = this.#turns.findTurnByExecutionKey.bind(this.#turns);
  readonly getTurn = this.#turns.getTurn.bind(this.#turns);
  readonly listTurnRequests = this.#turns.listTurnRequests.bind(this.#turns);
  readonly findHeldTurn = this.#turns.findHeldTurn.bind(this.#turns);
  readonly findTurnByInterruptWake = this.#turns.findTurnByInterruptWake.bind(this.#turns);
  readonly lockTurnForExit = this.#turns.lockTurnForExit.bind(this.#turns);
  readonly getInboundBatching = this.#turns.getInboundBatching.bind(this.#turns);
  readonly listPendingInbound = this.#turns.listPendingInbound.bind(this.#turns);
  readonly hasWaitingInbound = this.#turns.hasWaitingInbound.bind(this.#turns);
  readonly listNewestWaitingInbound = this.#turns.listNewestWaitingInbound.bind(this.#turns);
  readonly listInboundRows = this.#turns.listInboundRows.bind(this.#turns);
  readonly admitTurn = this.#turns.admitTurn.bind(this.#turns);
  readonly insertOrRecoverPipelineTurn = this.#turns.insertOrRecoverPipelineTurn.bind(this.#turns);
  readonly deferToTurn = this.#turns.deferToTurn.bind(this.#turns);
  readonly pauseTurn = this.#turns.pauseTurn.bind(this.#turns);
  readonly resumeTurn = this.#turns.resumeTurn.bind(this.#turns);
  readonly requestInterrupt = this.#turns.requestInterrupt.bind(this.#turns);
  readonly setTurnUserMessage = this.#turns.setTurnUserMessage.bind(this.#turns);
  readonly completeTurn = this.#turns.completeTurn.bind(this.#turns);
  readonly failTurn = this.#turns.failTurn.bind(this.#turns);
  readonly interruptTurn = this.#turns.interruptTurn.bind(this.#turns);
  readonly releaseTurn = this.#turns.releaseTurn.bind(this.#turns);
  readonly consumeSettlementWake = this.#turns.consumeSettlementWake.bind(this.#turns);
  readonly clearCooldownEpoch = this.#turns.clearCooldownEpoch.bind(this.#turns);
  readonly boundExitWrite = this.#turns.boundExitWrite.bind(this.#turns);

  readonly insertOrRecoverTurnInputs = this.#turnInputs.insertOrRecoverTurnInputs.bind(
    this.#turnInputs,
  );
  readonly getTurnInputs = this.#turnInputs.getTurnInputs.bind(this.#turnInputs);

  readonly getTurnIteration = this.#turnIterations.getTurnIteration.bind(this.#turnIterations);
  readonly listTurnIterations = this.#turnIterations.listTurnIterations.bind(this.#turnIterations);
  readonly claimIteration = this.#turnIterations.claimIteration.bind(this.#turnIterations);
  readonly holdIteration = this.#turnIterations.holdIteration.bind(this.#turnIterations);
  readonly recordIterationOutcome = this.#turnIterations.recordIterationOutcome.bind(
    this.#turnIterations,
  );
  readonly completeIteration = this.#turnIterations.completeIteration.bind(this.#turnIterations);
  readonly insertCapIteration = this.#turnIterations.insertCapIteration.bind(this.#turnIterations);
  readonly setIterationApology = this.#turnIterations.setIterationApology.bind(
    this.#turnIterations,
  );
  readonly startToolCall = this.#turnIterations.startToolCall.bind(this.#turnIterations);
  readonly settleToolCall = this.#turnIterations.settleToolCall.bind(this.#turnIterations);
  readonly closeFailedTurnRows = this.#turnIterations.closeFailedTurnRows.bind(
    this.#turnIterations,
  );
  readonly recordInterruptedFragment = this.#turnIterations.recordInterruptedFragment.bind(
    this.#turnIterations,
  );
  readonly closeInterruptedTurnRows = this.#turnIterations.closeInterruptedTurnRows.bind(
    this.#turnIterations,
  );

  readonly readTurnLiveness = this.#turnLiveness.readTurnLiveness.bind(this.#turnLiveness);

  readonly listHeldTurns = this.#turnReconcile.listHeldTurns.bind(this.#turnReconcile);
  readonly listOwedSettlementTurns = this.#turnReconcile.listOwedSettlementTurns.bind(
    this.#turnReconcile,
  );
  readonly listOwedTurnDeliveries = this.#turnReconcile.listOwedTurnDeliveries.bind(
    this.#turnReconcile,
  );
  readonly redriveSettlementWake = this.#turnReconcile.redriveSettlementWake.bind(
    this.#turnReconcile,
  );

  readonly listSweepableTurns = this.#turnRetention.listSweepableTurns.bind(this.#turnRetention);
  readonly readSettledToolCalls = this.#turnRetention.readSettledToolCalls.bind(
    this.#turnRetention,
  );
  readonly sweepTerminalTurns = this.#turnRetention.sweepTerminalTurns.bind(this.#turnRetention);
  readonly listAgedDeliveries = this.#turnRetention.listAgedDeliveries.bind(this.#turnRetention);
  readonly deleteAgedDeliveries = this.#turnRetention.deleteAgedDeliveries.bind(
    this.#turnRetention,
  );

  readonly getVoiceConfig = this.#voiceConfig.getVoiceConfig.bind(this.#voiceConfig);
  readonly upsertVoiceConfig = this.#voiceConfig.upsertVoiceConfig.bind(this.#voiceConfig);
  readonly deleteVoiceConfig = this.#voiceConfig.deleteVoiceConfig.bind(this.#voiceConfig);
}
