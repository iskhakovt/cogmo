/**
 * The agent: its tools and prompt source, the `/reflect` and `/compact`
 * drivers, and the Inngest functions that run turns, pipelines, the Observer
 * and scheduled tasks.
 */

import { createAttachmentReader } from "../agent/attachments/attachment-reader.js";
import { BUILT_IN_SERVICE_GUIDANCE, builtInToolSpecs } from "../agent/built-ins.js";
import type { CodingService } from "../agent/coding/service.js";
import { compactConversation } from "../agent/conversation/compact-conversation.js";
import { createCooldownLapseWakeActivities } from "../agent/cooldown-lapse-wake.js";
import { createDocumentTools } from "../agent/document-tools.js";
import { createObserverActivities, triggerReflection } from "../agent/evolution/index.js";
import { ImageToolsLoader } from "../agent/image-tools-loader.js";
import { runStreamingAgentLoop } from "../agent/loop.js";
import { createPipelineGateActivities } from "../agent/pipeline/gate-functions.js";
import { type AgenticStageDeps, runAgenticStage } from "../agent/pipeline/run-agentic-stage.js";
import { createPipelineStageRunner } from "../agent/pipeline/stage-runner.js";
import { DefaultPromptSource } from "../agent/prompt.js";
import { createScheduledTaskFireActivities } from "../agent/scheduling/scheduled-task-fire.js";
import { createSchedulingTickerActivities } from "../agent/scheduling/ticker.js";
import { createDefaultTools, type ToolSpec } from "../agent/tools.js";
import { env } from "../env.js";
import type { EventPublisher } from "../inngest/durable.js";
import { LARGEST_ATTACHMENT_BUDGET_BYTES } from "../llm/attachment-limits.js";
import type { McpRegistryImpl } from "../mcp/registry.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import type { DeliveryRouter } from "../transport/delivery-router.js";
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
  { promptSource, attachmentReader }: Pick<AgentTools, "promptSource" | "attachmentReader">,
) {
  // Sync Observer driver injected into every Transport so `/reflect` can
  // run the Observer in-process and reply with the digest in the same turn.
  // Shares deps and `runObserver` with the Observer's Temporal function.
  const reflectionTrigger = (conversationId: string) =>
    triggerReflection(conversationId, observerDeps(core));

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
  codingServiceFactory: (conversationId: string) => CodingService;
  skillRunner: SkillRunnerImpl;
  mcpRegistry: McpRegistryImpl;
  owedRelay: Pick<OwedEventRelay, "wake">;
}

export function createAgentFunctions(core: CoreDeps, wiring: AgentFunctionWiring) {
  const {
    publisher,
    agentTools,
    timing,
    deliveryRouter,
    codingServiceFactory,
    skillRunner,
    mcpRegistry,
    owedRelay,
  } = wiring;
  const { tools, imageToolsLoader, promptSource } = agentTools;

  // What a chat turn and an agentic pipeline stage both run the agent loop with.
  const turnDeps: AgenticStageDeps = {
    runInTx: core.runInTx,
    publisher,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    resolveProvider: core.resolveProvider,
    tools,
    imageToolsLoader,
    memory: core.memory,
    promptSource,
    fileWorkspace: core.fileWorkspace,
    attachmentReader: agentTools.attachmentReader,
    deliveryRouter,
    runStreamingAgentLoop,
    codingServiceFactory,
    skillRunner,
    mcpRegistry,
    userTimezone: env.USER_TIMEZONE,
    // An unexplained divergence opens an epoch and is counted; tests throw
    // (design/prompt-caching.md → Head check).
    prefixViolation: "reopen",
  };

  // User-defined pipeline runs (design/pipelines.md → Execution Model): one
  // short function per stage, gates parked in the DB behind a timeout waiter,
  // and a resolver that owns the `waiting_gate` transition for taps and
  // timeouts alike. The gates' functions run on Temporal.
  const pipelineStageRunner = createPipelineStageRunner({
    runInTx: core.runInTx,
    runStore: core.pipelineRunStore,
    deliveryRouter,
    publisher,
    executeAgenticStage: (args, steps, log) => runAgenticStage(turnDeps, args, steps, log),
  });

  // Scheduled-task ticker — static 1-min cron that locks due rows from
  // `scheduled_tasks` and owes their `agent/scheduled-task.fire` events.
  // See `src/agent/scheduling/ticker.ts`.
  const activities = {
    ...createSchedulingTickerActivities({
      runInTx: core.runInTx,
      store: core.agentStore,
      owedEvents: core.owedEventStore,
      relay: owedRelay,
    }),
    // Scheduled-task fire — admits a fire: a synthetic inbound on the engaged
    // conversation or a fresh one, with its `inbound/arrived` owed. See
    // `src/agent/scheduling/scheduled-task-fire.ts`.
    ...createScheduledTaskFireActivities({
      runInTx: core.runInTx,
      agentStore: core.agentStore,
      transportStore: core.transportStore,
      owedEvents: core.owedEventStore,
      idleTimeoutMs: timing.idleTimeoutMs,
      clock: () => new Date(),
      relay: owedRelay,
    }),
    ...createPipelineGateActivities({
      runInTx: core.runInTx,
      runStore: core.pipelineRunStore,
      deliveryRouter,
    }),
    ...createObserverActivities(observerDeps(core)),
    // The wake at the lapse of a streak's first cooldown (design/turn-batching.md
    // → After a failure).
    ...createCooldownLapseWakeActivities({
      runInTx: core.runInTx,
      conversationStore: core.agentStore,
    }),
  };

  return {
    pipelineStageRunner,
    activities,
  };
}

/** The Observer's deps, shared by its activities and the `/reflect` driver. */
function observerDeps(core: CoreDeps) {
  return {
    runInTx: core.runInTx,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    resolveProvider: core.resolveProvider,
    memory: core.memory,
  };
}
