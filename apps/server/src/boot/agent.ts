/**
 * The agent: its tools and prompt source, the `/reflect` and `/compact`
 * drivers, and the activities of the functions that run the chat turn, a
 * pipeline's stages and gates, the Observer and scheduled tasks.
 */

import { setTimeout as sleepFor } from "node:timers/promises";
import { createAttachmentReader } from "../agent/attachments/attachment-reader.js";
import { normalizeImage, screenImage } from "../agent/attachments/normalize-image.js";
import { BUILT_IN_SERVICE_GUIDANCE, builtInToolSpecs, builtInTools } from "../agent/built-ins.js";
import type { CodingService } from "../agent/coding/service.js";
import { compactConversation } from "../agent/conversation/compact-conversation.js";
import { createCooldownLapseWakeActivities } from "../agent/cooldown-lapse-wake.js";
import { createDocumentTools } from "../agent/document-tools.js";
import { createObserverActivities, triggerReflection } from "../agent/evolution/index.js";
import { createTurnActivities } from "../agent/handle-message/create-turn-activities.js";
import { createTurnReportActivities } from "../agent/handle-message/report-turn-failure.js";
import type { FailTurnAndArmArgs } from "../agent/handle-message/turn-activities.js";
import { ImageToolsLoader } from "../agent/image-tools-loader.js";
import { createStageActivities } from "../agent/pipeline/create-stage-activities.js";
import { stageCompletion } from "../agent/pipeline/end-stage-turn.js";
import { createPipelineGateActivities } from "../agent/pipeline/gate-functions.js";
import { DefaultPromptSource } from "../agent/prompt.js";
import { createScheduledTaskFireActivities } from "../agent/scheduling/scheduled-task-fire.js";
import { createSchedulingTickerActivities } from "../agent/scheduling/ticker.js";
import { subAgentTools } from "../agent/subagent/sub-agent-tool-builder.js";
import { createDefaultTools, type ToolSpec } from "../agent/tools.js";
import { admitTurn } from "../agent/turn/admit-wake.js";
import { failTurn } from "../agent/turn/fail-turn.js";
import { createTurnReconcileActivities } from "../agent/turn/reconcile/create-turn-reconcile-activities.js";
import { temporalOwnerWorkflows } from "../agent/turn/reconcile/owner-workflows.js";
import { createResumePausedTurnActivities } from "../agent/turn/resume-paused-turn.js";
import { createTurnRetentionActivities } from "../agent/turn/retention/create-turn-retention-activities.js";
import { createRouteWakeActivities } from "../agent/turn/route-wake.js";
import {
  PHASE_RETRIES,
  systemTimer,
  temporalTurnControl,
} from "../agent/turn/send-turn-control.js";
import { env } from "../env.js";
import type { RecallCheck } from "../liveness/recall-check.js";
import { LARGEST_ATTACHMENT_BUDGET_BYTES } from "../llm/attachment-limits.js";
import type { McpRegistryImpl } from "../mcp/registry.js";
import { type RequestDraftArgs, requestDraft } from "../skills/draft/request-draft.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import { skillTools } from "../skills/skill-tool-builder.js";
import { activityGroups } from "../temporal/activity-groups.js";
import type { TemporalConnection } from "../temporal/client.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { adapterModules } from "../transport/adapters/index.js";
import type { ChannelActions } from "../transport/channel-actions.js";
import type { DeliveryRouter } from "../transport/delivery-router.js";
import { postPipelineActivation } from "../transport/post-pipeline-activation.js";
import type { IsSomeoneThere } from "../transport/someone-there.js";
import { createDbVoiceResolver } from "../voice/resolver.js";
import type { BootstrapOptions, CoreDeps } from "./stages.js";
import type { SessionTiming } from "./transport.js";

/** The tool registry and prompt source every turn and agentic stage runs with. */
export function createAgentTools(
  core: CoreDeps,
  webTools: ReadonlyArray<ToolSpec>,
  opts: BootstrapOptions,
) {
  const imageToolsLoader = new ImageToolsLoader({
    runInTx: core.runInTx,
    agentStore: core.agentStore,
    secretsStore: core.secretsStore,
    attachments: core.attachmentStore,
    ...((opts.falFetchOverride || opts.veniceFetchOverride) && {
      fetchOverrides: {
        ...(opts.falFetchOverride && { fal: opts.falFetchOverride }),
        ...(opts.veniceFetchOverride && { venice: opts.veniceFetchOverride }),
      },
    }),
  });
  const documentTools = createDocumentTools(core.attachmentStore);

  const tools = createDefaultTools(
    builtInToolSpecs({ webTools, documentTools }),
    env.USER_TIMEZONE,
  );
  const promptSource = new DefaultPromptSource({
    serviceGuidance: BUILT_IN_SERVICE_GUIDANCE,
  });
  // One memo per process, shared by chat turns, stages and `/compact`.
  const attachmentReader = createAttachmentReader(
    core.attachmentStore,
    LARGEST_ATTACHMENT_BUDGET_BYTES,
  );
  return { imageToolsLoader, tools, promptSource, attachmentReader };
}

type AgentTools = ReturnType<typeof createAgentTools>;

/** In-process `/reflect` and `/compact`, injected into every Transport. */
export function createConversationTriggers(
  core: CoreDeps,
  publisher: EventPublisher,
  { promptSource, attachmentReader }: Pick<AgentTools, "promptSource" | "attachmentReader">,
) {
  // Sync Observer driver injected into every Transport so `/reflect` can
  // run the Observer in-process and reply with the digest in the same turn.
  // Shares deps and `runObserver` with the Observer's Temporal function.
  const reflectionTrigger = (conversationId: string) =>
    triggerReflection(conversationId, { ...observerDeps(core), publisher });

  // Sync compaction driver injected into every Transport so `/compact` can
  // summarize and store in-process, ahead of the budget pressure that would
  // otherwise trigger it at the front of the user's next turn.
  const compactionTrigger = (conversationId: string) =>
    compactConversation(conversationId, {
      runInTx: core.runInTx,
      agentStore: core.agentStore,
      transportStore: core.transportStore,
      resolveProvider: core.resolveProvider,
      promptSource,
      attachmentReader,
    });

  return { reflectionTrigger, compactionTrigger };
}

export interface AgentFunctionWiring {
  publisher: EventPublisher;
  agentTools: AgentTools;
  timing: SessionTiming;
  deliveryRouter: DeliveryRouter;
  channelActions: ChannelActions;
  isSomeoneThere: IsSomeoneThere;
  codingServiceFactory: (conversationId: string) => CodingService;
  skillRunner: SkillRunnerImpl;
  mcpRegistry: McpRegistryImpl;
  owedRelay: Pick<OwedEventRelay, "wake">;
  /** Watches the turns' recalls, and says when auto-recall isn't worth trying. */
  recall: Pick<RecallCheck, "available" | "observe">;
  /** Whether a skill draft's coding task has a sandbox to run in. */
  codingSandboxConfigured: boolean;
  /**
   * What the turn reconciler and the retention sweep ask about a row's owner
   * workflow, and what `resume-paused-turn` sends a turn's workflow its update through.
   */
  temporal: Pick<TemporalConnection, "client" | "namespace">;
}

export function createAgentFunctions(
  core: CoreDeps,
  wiring: AgentFunctionWiring,
  opts: BootstrapOptions,
) {
  const {
    publisher,
    agentTools,
    timing,
    deliveryRouter,
    channelActions,
    isSomeoneThere,
    codingServiceFactory,
    skillRunner,
    mcpRegistry,
    owedRelay,
    recall,
    codingSandboxConfigured,
    temporal,
  } = wiring;
  const { tools, imageToolsLoader, promptSource } = agentTools;

  // Every turn's tools, in the order the model sees them: recorded requests and
  // prompt caches hold it.
  const toolProviders = [
    builtInTools(tools),
    imageToolsLoader,
    subAgentTools(core),
    skillTools(skillRunner),
    mcpRegistry,
  ];

  // What a chat turn and an agentic pipeline stage both prepare and run with.
  const turnDeps = {
    runInTx: core.runInTx,
    publisher,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    isSomeoneThere,
    resolveProvider: core.resolveProvider,
    toolProviders,
    memory: recall.observe(core.memory),
    recallAvailable: () => recall.available(),
    promptSource,
    fileWorkspace: core.fileWorkspace,
    attachmentReader: agentTools.attachmentReader,
    deliveryRouter,
    codingServiceFactory,
    skillRunner,
    requestSkillDraft: (args: RequestDraftArgs) =>
      requestDraft(
        {
          runInTx: core.runInTx,
          draftStore: core.skillDraftStore,
          codingStore: core.codingStore,
          agentStore: core.agentStore,
          transportStore: core.transportStore,
          owedEvents: core.owedEventStore,
          relay: owedRelay,
          ownerUserId: core.user.id,
          sandboxConfigured: codingSandboxConfigured,
          userTimezone: env.USER_TIMEZONE,
        },
        args,
      ),
    userTimezone: env.USER_TIMEZONE,
    // An unexplained divergence opens an epoch and is counted; tests throw
    // (design/prompt-caching.md → Head check).
    prefixViolation: "reopen",
  } as const;

  // Voice: a lazy per-turn resolver over `voice_config` and its secrets,
  // caching constructed providers by content hash, so a config edit or a
  // secret rotation takes effect on the next turn (design/voice.md).
  const voiceResolver = createDbVoiceResolver({
    runInTx: core.runInTx,
    agentStore: core.agentStore,
    secretsStore: core.secretsStore,
    ...(opts.voiceFetchOverride && { fetch: opts.voiceFetchOverride }),
  });

  // Fail over the kind (design/turn-workflow.md → Failure exit): the turn's
  // own exit, the lane report's and the reconciler's abandon all run it.
  const failTurnEdge = (args: FailTurnAndArmArgs) =>
    failTurn(
      {
        runInTx: core.runInTx,
        turnStore: core.agentStore,
        conversationStore: core.agentStore,
        stageRuns: core.stageRunStore,
        owedEvents: core.owedEventStore,
        relay: owedRelay,
      },
      args,
    );

  // The chat turn on Temporal (design/turn-workflow.md): routing, the turn
  // workflow's activities, its lane report, `/repair`'s resume, the reconciler
  // and the retention sweep.
  const turnActivities = activityGroups(
    createRouteWakeActivities({
      runInTx: core.runInTx,
      turnStore: core.agentStore,
      owedEvents: core.owedEventStore,
      relay: owedRelay,
      busyPolicy: env.TURN_BUSY_POLICY,
      agentStore: core.agentStore,
      deliveryRouter,
    }),
    createTurnActivities({
      ...turnDeps,
      attachments: core.attachmentStore,
      images: { screen: screenImage, normalize: normalizeImage },
      voiceResolver,
      pipelineStore: core.pipelineStore,
      pipelineRunStore: core.pipelineRunStore,
      onCompleted: stageCompletion({ stageRuns: core.stageRunStore }),
      pipelineGateChannelTypes: new Set(
        adapterModules
          .filter((module) => module.pipelineGates === true)
          .map((module) => module.channelType),
      ),
      postPipelineActivation: (args) =>
        postPipelineActivation(
          { runInTx: core.runInTx, transportStore: core.transportStore, channelActions },
          args,
        ),
      admitTurn: (args) =>
        admitTurn(
          {
            runInTx: core.runInTx,
            turnStore: core.agentStore,
            owedEvents: core.owedEventStore,
            relay: owedRelay,
          },
          args,
        ),
      failTurn: failTurnEdge,
    }),
    createTurnReportActivities({ failTurnAndArm: failTurnEdge }),
    // `/repair`'s resume request sent to the paused turn's workflow
    // (design/turn-workflow.md → Controls).
    createResumePausedTurnActivities({
      runInTx: core.runInTx,
      turnStore: core.agentStore,
      turnControl: temporalTurnControl(temporal.client.workflow),
      phaseRetry: { ...PHASE_RETRIES, wait: (ms) => sleepFor(ms) },
      timer: systemTimer(),
    }),
    createTurnReconcileActivities({
      runInTx: core.runInTx,
      turnReconcileStore: core.agentStore,
      cutoverStore: core.agentStore,
      owners: temporalOwnerWorkflows(temporal),
      now: () => new Date(),
      owedEvents: core.owedEventStore,
      relay: owedRelay,
      failTurn: failTurnEdge,
    }),
    createTurnRetentionActivities({
      runInTx: core.runInTx,
      turnRetentionStore: core.agentStore,
      attachments: core.attachmentStore,
      random: Math.random,
      owners: temporalOwnerWorkflows(temporal),
      now: () => new Date(),
    }),
  );

  // Scheduled-task ticker — static 1-min cron that locks due rows from
  // `scheduled_tasks` and owes their `agent/scheduled-task.fire` events.
  // See `src/agent/scheduling/ticker.ts`.
  const activities = [
    ...turnActivities,
    ...activityGroups(
      createSchedulingTickerActivities({
        runInTx: core.runInTx,
        store: core.agentStore,
        owedEvents: core.owedEventStore,
        relay: owedRelay,
      }),
      // Scheduled-task fire — admits a fire: a synthetic inbound on the engaged
      // conversation or a fresh one, with its `inbound/arrived` owed. See
      // `src/agent/scheduling/scheduled-task-fire.ts`.
      createScheduledTaskFireActivities({
        runInTx: core.runInTx,
        agentStore: core.agentStore,
        transportStore: core.transportStore,
        owedEvents: core.owedEventStore,
        isSomeoneThere,
        idleTimeoutMs: timing.idleTimeoutMs,
        clock: () => new Date(),
        relay: owedRelay,
      }),
      // User-defined pipeline runs (design/pipelines.md → Execution Model): one
      // job per stage, gates parked in the DB behind a timeout waiter, and a
      // resolver that owns the `waiting_gate` transition for taps and timeouts
      // alike.
      createStageActivities({
        ...turnDeps,
        runStore: core.pipelineRunStore,
        stageRuns: core.stageRunStore,
        turnStore: core.agentStore,
        transcriptStore: core.agentStore,
      }),
      createPipelineGateActivities({
        runInTx: core.runInTx,
        runStore: core.pipelineRunStore,
        deliveryRouter,
        owedEvents: core.owedEventStore,
        relay: owedRelay,
      }),
      createObserverActivities(observerDeps(core)),
      // The wake at the lapse of a streak's first cooldown (design/turn-batching.md
      // → After a failure).
      createCooldownLapseWakeActivities({
        runInTx: core.runInTx,
        conversationStore: core.agentStore,
      }),
    ),
  ];

  return { activities };
}

/** The Observer's deps, shared by its activities and the `/reflect` driver. */
function observerDeps(core: CoreDeps) {
  return {
    runInTx: core.runInTx,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    resolveProvider: core.resolveProvider,
    memory: core.memory,
    timezone: env.USER_TIMEZONE,
  };
}
