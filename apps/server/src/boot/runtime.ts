/**
 * Stage 4: the agent runtime `cogmo serve` runs — every Inngest function and
 * Temporal activity, the channel adapters, the liveness registry, and the long-lived bookkeeping a
 * one-shot CLI must not start. The order below is the construction order:
 * the model catalog loads before the channels start, the runtime defaults are
 * seeded before `startChannels` matches the web channel's adapter, and the
 * MCP registry exists before any Transport is built over it.
 */

import { lookup } from "node:dns/promises";
import { metrics } from "@opentelemetry/api";
import {
  runBranchSweepCronFunction,
  runBranchSweepRepoFunction,
} from "../agent/coding/cleanup-orphan-run-branches.js";
import { codingLeafFunctions } from "../agent/coding/leaf-functions.js";
import { createIdleTimerActivities, idleTimerFunction } from "../agent/idle-timer.js";
import { scheduledTaskTickerFunction } from "../agent/scheduling/ticker.js";
import { createWebTools } from "../agent/web-tools.js";
import { env } from "../env.js";
import type { EventPublisher } from "../inngest/durable.js";
import { channelChecks } from "../liveness/channel-check.js";
import { LivenessRegistry, SYSTEM_CLOCK } from "../liveness/registry.js";
import { sandboxReaperFunction } from "../sandbox/reaper.js";
import { skillCronTickerFunction } from "../skills/cron-ticker.js";
import { skillVenvsReaperFunction } from "../skills/deps-reaper-function.js";
import { skillsMirrorReconcileFunction } from "../skills/mirror-reconcile.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import { skillRunsSweeperFunction } from "../skills/runs-sweeper.js";
import type { RegisteredFunction } from "../temporal/flow/define.js";
import { boundaryFunctions } from "../transport/boundary/functions.js";
import { createAgentFunctions, createAgentTools, createConversationTriggers } from "./agent.js";
import { createCodingRuntime } from "./coding.js";
import { loadLiveModelCatalog, modelCatalogActivities, modelCatalogFunctions } from "./llm.js";
import { seedRuntimeDefaults } from "./locked-bootstrap.js";
import { startMcpRegistry } from "./mcp.js";
import { createSkillFunctions } from "./skills.js";
import type { BootstrapOptions, CoreDeps, RuntimeDeps, SandboxDeps } from "./stages.js";
import {
  boundaryActivities,
  createSessionFunctions,
  sessionTiming,
  startTransport,
} from "./transport.js";

/**
 * Every function Temporal runs. Definitions are config alone, so a one-shot
 * command builds the same publisher without the runtime. A function's
 * activities go in `temporalActivities` below.
 */
export function temporalFunctions(): RegisteredFunction[] {
  return [
    scheduledTaskTickerFunction,
    skillCronTickerFunction,
    skillRunsSweeperFunction,
    skillVenvsReaperFunction,
    skillsMirrorReconcileFunction,
    sandboxReaperFunction,
    runBranchSweepCronFunction,
    runBranchSweepRepoFunction,
    ...modelCatalogFunctions(),
    ...boundaryFunctions(),
    ...codingLeafFunctions(),
    idleTimerFunction(sessionTiming().idleTimeoutMs),
  ];
}

export async function bootstrapRuntime(
  core: CoreDeps,
  sandbox: SandboxDeps,
  skillRunner: SkillRunnerImpl,
  publisher: EventPublisher,
  opts: BootstrapOptions = {},
): Promise<RuntimeDeps> {
  await loadLiveModelCatalog(core);
  const coding = createCodingRuntime(core, sandbox, skillRunner, publisher, opts);

  // Tool clients live with the agent loop that consumes them. Core
  // exposes credentials as strings; runtime turns them into clients.
  const webTools = createWebTools(core.tavilyKey, core.openrouterKey, (hostname) =>
    lookup(hostname, { all: true }),
  );

  // Fal image catalog + web channel, under the bootstrap lock; the web channel
  // must exist before `startChannels` matches its placeholder adapter.
  await seedRuntimeDefaults(
    {
      bootstrapLock: core.bootstrapLock,
      runInTx: core.runInTx,
      agentStore: core.agentStore,
      transportStore: core.transportStore,
      secretsStore: core.secretsStore,
    },
    { userId: core.user.id, ...(env.FAL_API_KEY && { envFalApiKey: env.FAL_API_KEY }) },
  );
  const agentTools = createAgentTools(core, webTools, opts);
  const timing = sessionTiming();
  const mcpRegistry = await startMcpRegistry(core);
  const triggers = createConversationTriggers(core, agentTools);

  const transport = await startTransport(core, {
    publisher,
    idleTimeoutMs: timing.idleTimeoutMs,
    skillRunner,
    mcpRegistry,
    codingStreamingRegistry: coding.codingStreamingRegistry,
    triggerReflection: triggers.reflectionTrigger,
    compactConversation: triggers.compactionTrigger,
  });
  const session = createSessionFunctions(timing);
  const agent = createAgentFunctions(
    core,
    {
      publisher,
      agentTools,
      timing,
      deliveryRouter: transport.deliveryRouter,
      codingServiceFactory: coding.codingServiceFactory,
      skillRunner,
      mcpRegistry,
    },
    opts,
  );
  const skills = createSkillFunctions(core, sandbox, skillRunner);
  // Built before `serve` starts the web UI, so `/health`'s first read has a verdict.
  const liveness = LivenessRegistry.start(
    channelChecks(transport.adapters, transport.unsupportedChannels),
    { meter: metrics.getMeter("cogmo"), clock: SYSTEM_CLOCK },
  );

  // biome-ignore lint/suspicious/noExplicitAny: Inngest function types vary by trigger
  const functions: any[] = [
    agent.handleMessage,
    agent.observer,
    agent.recoverConversation,
    agent.handleMessageReconcile,
    agent.scheduledTaskFire,
    skills.skillCronFire,
    agent.pipelineStageRunner,
    agent.pipelineGateWaiter,
    agent.pipelineGateResolver,
    ...session.debounceFunctions,
    ...transport.channelFunctions,
    ...coding.codingFunctions,
  ];
  // The activities of `temporalFunctions()`, by name.
  const temporalActivities: RuntimeDeps["temporalActivities"] = {
    ...modelCatalogActivities(core),
    ...boundaryActivities(core, publisher, transport.channelActions),
    ...agent.activities,
    ...skills.activities,
    ...coding.codingActivities,
    ...createIdleTimerActivities({
      runInTx: core.runInTx,
      agentStore: core.agentStore,
      transportStore: core.transportStore,
    }),
  };

  return {
    functions,
    temporalActivities,
    adapters: transport.adapters,
    liveness,
    mcpRegistry,
    webTransport: transport.webTransport,
    webStreamRegistry: transport.webStreamRegistry,
    codingStreams: coding.codingStreamingRegistry,
  };
}
