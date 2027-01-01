/**
 * Stage 4: the agent runtime `cogmo serve` runs — every Temporal activity, the
 * channel adapters, the liveness registry, and the long-lived bookkeeping a
 * one-shot CLI must not start. The order below is the construction order:
 * the model catalog loads before the channels start, the runtime defaults are
 * seeded before `startChannels` matches the web channel's adapter, and the
 * MCP registry exists before any Transport is built over it.
 */

import { lookup } from "node:dns/promises";
import { metrics } from "@opentelemetry/api";
import { match } from "ts-pattern";
import { GITHUB_REQUEST_TIMEOUT_MS } from "../agent/coding/github-budgets.js";
import { codingLeafFunctions } from "../agent/coding/leaf-functions.js";
import { codingTaskFunctions } from "../agent/coding/task-functions.js";
import { cooldownLapseWakeFunction } from "../agent/cooldown-lapse-wake.js";
import { describeOtherNamespace } from "../agent/cutover/check-namespace.js";
import { type HandoverStepsDeps, handoverSteps } from "../agent/cutover/handover-steps.js";
import type { CodingSandboxAtCutover } from "../agent/cutover/rearm-coding-tasks.js";
import { runCutover } from "../agent/cutover/run-cutover.js";
import { createDebounceRouterActivities, debounceRouterFunction } from "../agent/debounce.js";
import { observerFunctions } from "../agent/evolution/index.js";
import { createIdleTimerActivities, idleTimerFunction } from "../agent/idle-timer.js";
import { pipelineGateFunctions } from "../agent/pipeline/gate-functions.js";
import { loadGateQuestion } from "../agent/pipeline/gate-question.js";
import { pipelineStageFunctions } from "../agent/pipeline/stage-functions.js";
import { tellNarrowedStages } from "../agent/pipeline/tell-narrowed-stages.js";
import { scheduledTaskFireFunction } from "../agent/scheduling/scheduled-task-fire.js";
import { scheduledTaskTickerFunction } from "../agent/scheduling/ticker.js";
import { turnFunctions } from "../agent/turn-functions.js";
import { createWebTools } from "../agent/web-tools.js";
import { env } from "../env.js";
import { channelChecks } from "../liveness/channel-check.js";
import { CRON_CHECK_BOUNDS, cronChecks } from "../liveness/cron-check.js";
import {
  EGRESS_LISTENER_CHECK_BOUNDS,
  egressListenerCheck,
} from "../liveness/egress-listener-check.js";
import { FIRES_CHECK_BOUNDS, firesCheck } from "../liveness/fires-check.js";
import {
  MEMORY_OPERATIONS_CHECK_BOUNDS,
  memoryOperationsCheck,
} from "../liveness/memory-operations-check.js";
import { OPEN_TURN_CHECK_BOUNDS, openTurnCheck } from "../liveness/open-turn-check.js";
import { OWED_EVENTS_CHECK_BOUNDS, owedEventsCheck } from "../liveness/owed-events-check.js";
import { RECALL_CHECK_BOUNDS, recallCheck } from "../liveness/recall-check.js";
import { type Liveness, LivenessRegistry, SYSTEM_CLOCK } from "../liveness/registry.js";
import {
  STALLED_WORKFLOWS_CHECK_BOUNDS,
  stalledWorkflowsCheck,
} from "../liveness/stalled-workflows-check.js";
import { logger } from "../logger.js";
import { sandboxReaperFunction } from "../sandbox/reaper.js";
import { skillCronFireFunction } from "../skills/cron-fire.js";
import { skillCronTickerFunction } from "../skills/cron-ticker.js";
import { skillVenvsReaperFunction } from "../skills/deps-reaper-function.js";
import {
  createSkillDraftActivities,
  skillDraftFunctions,
} from "../skills/draft/draft-activities.js";
import type { EgressListener } from "../skills/egress/listener.js";
import { skillsMirrorReconcileFunction } from "../skills/mirror-reconcile.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import { skillRunsSweeperFunction } from "../skills/runs-sweeper.js";
import { activityGroups } from "../temporal/activity-groups.js";
import { readCronRuns, scheduledFunctions } from "../temporal/cron-runs.js";
import type { RegisteredFunction } from "../temporal/flow/define.js";
import { OWED_RELAY_BOUNDS, startOwedEventRelay } from "../temporal/owed/relay.js";
import { readStalledWorkflows } from "../temporal/stalled-workflows.js";
import { adaptersByType } from "../transport/adapters/index.js";
import { boundaryFunctions } from "../transport/boundary/functions.js";
import {
  codingFailureNoticeFunction,
  createCodingFailureNoticeActivities,
} from "../transport/coding-failure-notice.js";
import {
  codingProgressFunction,
  createCodingProgressActivities,
} from "../transport/coding-progress.js";
import {
  createDirectReplySweepActivities,
  directReplySweepFunction,
} from "../transport/direct/reply-sweep.js";
import {
  createPipelineGatePromptActivities,
  pipelineGatePromptFunction,
} from "../transport/pipeline-gate-prompt.js";
import { postDraftCard } from "../transport/post-draft-card.js";
import {
  createSkillDeployOutcomeActivities,
  skillDeployOutcomeFunction,
} from "../transport/skill-deploy-outcome.js";
import {
  createSkillRunReturnedActivities,
  skillRunReturnedFunction,
} from "../transport/skill-run-returned.js";
import { askChannels } from "../transport/someone-there.js";
import { tellWithdrawnApprovals } from "../transport/tell-withdrawn-approvals.js";
import { loggableError } from "../util/loggable-error.js";
import { createAgentFunctions, createAgentTools, createConversationTriggers } from "./agent.js";
import { BootCheckError } from "./checks.js";
import { codingLeafActivities, createCodingRuntime } from "./coding.js";
import { warnLeftoverSettings } from "./leftover-settings.js";
import { loadLiveModelCatalog, modelCatalogActivities, modelCatalogFunctions } from "./llm.js";
import { seedRuntimeDefaults } from "./locked-bootstrap.js";
import { startMcpRegistry } from "./mcp.js";
import { createSkillFunctions } from "./skills.js";
import type { BootstrapOptions, CoreDeps, RuntimeDeps, SandboxDeps } from "./stages.js";
import type { Orchestration } from "./temporal.js";
import { boundaryActivities, sessionTiming, startTransport } from "./transport.js";

/**
 * Every function Temporal runs. Definitions are config alone, so a one-shot
 * command builds the same publisher without the runtime. A function's
 * activities go in `temporalActivities` below.
 */
export function temporalFunctions(): RegisteredFunction[] {
  return [
    scheduledTaskTickerFunction,
    scheduledTaskFireFunction,
    skillCronTickerFunction,
    skillCronFireFunction,
    skillRunsSweeperFunction,
    skillVenvsReaperFunction,
    skillsMirrorReconcileFunction,
    ...skillDraftFunctions(),
    sandboxReaperFunction,
    directReplySweepFunction,
    ...modelCatalogFunctions(),
    ...boundaryFunctions(),
    ...codingLeafFunctions(),
    ...codingTaskFunctions(),
    codingProgressFunction,
    codingFailureNoticeFunction,
    skillDeployOutcomeFunction,
    skillRunReturnedFunction,
    idleTimerFunction(sessionTiming().idleTimeoutMs),
    debounceRouterFunction(sessionTiming().debounceConfig),
    ...pipelineStageFunctions(),
    ...pipelineGateFunctions(),
    pipelineGatePromptFunction,
    ...observerFunctions(),
    cooldownLapseWakeFunction,
    ...turnFunctions(),
  ];
}

/** Run the cutover; a cutover error fails the boot. */
async function cutoverAtBoot(
  core: CoreDeps,
  { dispatcher, temporal }: Pick<Orchestration, "dispatcher" | "temporal">,
  idleTimeoutMs: number,
  codingSandbox: CodingSandboxAtCutover,
  octokitFactory: BootstrapOptions["octokitFactory"],
): Promise<void> {
  const deps: HandoverStepsDeps = {
    agentStore: core.agentStore,
    runStore: core.pipelineRunStore,
    stageRuns: core.stageRunStore,
    owedEvents: core.owedEventStore,
    draftStore: core.skillDraftStore,
    dispatcher,
    idleTimeoutMs,
    coding: {
      store: core.codingStore,
      secretsStore: core.secretsStore,
      codingSandbox,
      githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
      ...(octokitFactory && { octokitFactory }),
    },
  };
  const outcome = await runCutover(
    { bootstrapLock: core.bootstrapLock, runInTx: core.runInTx, store: core.agentStore },
    { namespaceId: temporal.namespaceId, steps: (fence) => handoverSteps(deps, fence) },
  );
  if (outcome.isErr()) {
    throw match(outcome.error)
      .with({ kind: "other_namespace" }, (e) => new BootCheckError(describeOtherNamespace(e)))
      .with(
        { kind: "rearm_refused" },
        ({ step, error }) =>
          new Error(`the cutover's ${step} re-arm was refused: ${JSON.stringify(error)}`),
      )
      .with(
        { kind: "completed_elsewhere" },
        ({ status }) =>
          new Error(
            `another boot or \`cogmo temporal rebuild\` moved the cutover to '${status}' during this boot's re-arm, after this boot's bootstrap lock connection was lost; restart this process`,
          ),
      )
      .exhaustive();
  }
  match(outcome.value)
    .with({ kind: "rearmed" }, ({ cutoverKind, rearmed }) =>
      logger.info({ kind: cutoverKind, rearmed }, "cutover re-arm done"),
    )
    .with({ kind: "already_done" }, () => undefined)
    .exhaustive();
  warnLeftoverSettings(process.env);
}

/** What the runtime reads of the skills stage. */
interface SkillsAtRuntime {
  skillRunner: SkillRunnerImpl;
  /** Null where the deployment runs no egress proxy. */
  egressListener: Pick<EgressListener, "state"> | null;
}

export async function bootstrapRuntime(
  core: CoreDeps,
  sandbox: SandboxDeps,
  { skillRunner, egressListener }: SkillsAtRuntime,
  orchestration: Pick<Orchestration, "publisher" | "dispatcher" | "temporal" | "registry">,
  opts: BootstrapOptions = {},
): Promise<RuntimeDeps> {
  const { publisher } = orchestration;
  await loadLiveModelCatalog(core);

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
  // Called from a turn's tool call, so only once the transport below has started.
  const mcpRegistry = await startMcpRegistry(core, (withdrawn) => {
    tellWithdrawnApprovals(
      {
        runInTx: core.runInTx,
        agentStore: core.agentStore,
        transportStore: core.transportStore,
        channelActions: transport.channelActions,
      },
      withdrawn,
    ).catch((err: unknown) => {
      logger.error({ err: loggableError(err) }, "telling of changed MCP tools failed");
    });
  });
  const triggers = createConversationTriggers(core, publisher, agentTools);

  // The cutover's re-arm, under the bootstrap lock, before the relay and the
  // channels admit anything and before `serve` starts the worker
  // (design/orchestration-temporal.md → Cutover → Boot).
  await cutoverAtBoot(
    core,
    orchestration,
    timing.idleTimeoutMs,
    sandbox.codingSandbox
      ? {
          kind: "configured",
          sandbox: sandbox.codingSandbox,
          askpassBaseDir: env.SANDBOX_ASKPASS_DIR,
        }
      : { kind: "absent", askpassBaseDir: env.SANDBOX_ASKPASS_DIR },
    opts.octokitFactory,
  );

  // Before the channels start, so an edge's first tap has a relay to wake.
  const owedRelay = startOwedEventRelay({
    runInTx: core.runInTx,
    store: core.owedEventStore,
    publisher,
    dispatcher: orchestration.dispatcher,
    bounds: OWED_RELAY_BOUNDS,
  });
  // After the relay, which the plan run's owed writes wake.
  const coding = createCodingRuntime(core, sandbox, skillRunner, owedRelay, opts);

  // Before anything here can send one: what is still being sent, a process that
  // died was sending (design/transport/notices.md).
  const lostNotices = await core.runInTx((tx) => core.agentStore.settleLostNotices(tx));
  if (lostNotices > 0) {
    logger.warn({ notices: lostNotices }, "the last process died sending notices; not sent again");
  }

  const transport = await startTransport(core, {
    publisher,
    owedRelay,
    idleTimeoutMs: timing.idleTimeoutMs,
    skillRunner,
    mcpRegistry,
    codingStreamingRegistry: coding.codingStreamingRegistry,
    triggerReflection: triggers.reflectionTrigger,
    compactConversation: triggers.compactionTrigger,
  });
  const isSomeoneThere = askChannels(adaptersByType, transport.webStreamRegistry);
  // Not awaited: a channel that doesn't answer holds up no start.
  void tellNarrowedStages({
    runInTx: core.runInTx,
    store: core.pipelineStore,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    isSomeoneThere,
    channelActions: transport.channelActions,
  }).catch((err: unknown) => {
    logger.error({ err: loggableError(err) }, "pipeline tools notice failed");
  });
  // The owner's bank, the only one a deployment has.
  const bankId = core.user.id;
  const recall = recallCheck({
    probe: (signal) => core.memory.probeRecall(bankId, signal),
    monotonic: () => SYSTEM_CLOCK.monotonic(),
    bounds: RECALL_CHECK_BOUNDS,
  });
  const agent = createAgentFunctions(
    core,
    {
      publisher,
      agentTools,
      timing,
      deliveryRouter: transport.deliveryRouter,
      channelActions: transport.channelActions,
      isSomeoneThere,
      codingServiceFactory: coding.codingServiceFactory,
      skillRunner,
      mcpRegistry,
      owedRelay,
      recall,
      codingSandboxConfigured: sandbox.codingSandbox !== null,
      temporal: orchestration.temporal,
    },
    opts,
  );
  const skills = createSkillFunctions(core, sandbox, skillRunner, owedRelay);
  // Built before `serve` starts the web UI, so `/health`'s first read has a verdict.
  const meter = metrics.getMeter("cogmo");
  const owedCheck = owedEventsCheck({
    runInTx: core.runInTx,
    store: core.owedEventStore,
    meter,
    wall: () => SYSTEM_CLOCK.wall(),
    bounds: OWED_EVENTS_CHECK_BOUNDS,
  });
  const firesUnresolved = firesCheck({
    oldestOwedFireAt: () => core.runInTx((tx) => core.agentStore.oldestOwedFireAt(tx)),
    wall: () => SYSTEM_CLOCK.wall(),
    bounds: FIRES_CHECK_BOUNDS,
  });
  // After the cutover step, whose row bounds the rows it reads.
  const openTurns = openTurnCheck({
    read: () => core.runInTx((tx) => core.agentStore.readTurnLiveness(tx)),
    wall: () => SYSTEM_CLOCK.wall(),
    bounds: OPEN_TURN_CHECK_BOUNDS,
  });
  const stalledWorkflows = stalledWorkflowsCheck({
    read: () =>
      readStalledWorkflows(orchestration.temporal, STALLED_WORKFLOWS_CHECK_BOUNDS.readDeadlineMs),
    wall: () => SYSTEM_CLOCK.wall(),
    bounds: STALLED_WORKFLOWS_CHECK_BOUNDS,
  });
  const memoryOperations = memoryOperationsCheck({
    read: (signal) => core.memory.listProcessingOperations(bankId, signal),
    wall: () => SYSTEM_CLOCK.wall(),
    bounds: MEMORY_OPERATIONS_CHECK_BOUNDS,
  });
  // Before the worker's boot reconciles the Schedules, which the check's grace covers.
  const crons = scheduledFunctions(orchestration.registry);
  const cronHeartbeats = cronChecks({
    crons,
    read: () => readCronRuns(orchestration.temporal, crons, CRON_CHECK_BOUNDS.readDeadlineMs),
    wall: () => SYSTEM_CLOCK.wall(),
    bounds: CRON_CHECK_BOUNDS,
  });
  const registry = LivenessRegistry.start(
    [
      ...channelChecks(transport.adapters, transport.unsupportedChannels),
      owedCheck,
      firesUnresolved,
      openTurns,
      stalledWorkflows,
      recall,
      memoryOperations,
      ...cronHeartbeats,
      ...(egressListener === null
        ? []
        : [egressListenerCheck(() => egressListener.state(), EGRESS_LISTENER_CHECK_BOUNDS)]),
    ],
    { meter, clock: SYSTEM_CLOCK },
  );
  const liveness: Liveness = {
    status: () => registry.status(),
    results: () => registry.results(),
    stop: () => {
      registry.stop();
      owedCheck.stop();
    },
  };

  // The activities of `temporalFunctions()`, by the group that defines them.
  const temporalActivities: RuntimeDeps["temporalActivities"] = [
    ...agent.activities,
    ...skills.activities,
    ...coding.codingActivities,
    ...activityGroups(
      modelCatalogActivities(core),
      boundaryActivities(core, owedRelay, transport.channelActions),
      codingLeafActivities(core, skillRunner, publisher, transport.channelActions),
      createIdleTimerActivities({ runInTx: core.runInTx, agentStore: core.agentStore }),
      createDirectReplySweepActivities({
        runInTx: core.runInTx,
        transportStore: core.transportStore,
        attachments: core.attachmentStore,
        retentionDays: env.DIRECT_REPLY_RETENTION_DAYS,
      }),
      createDebounceRouterActivities({
        runInTx: core.runInTx,
        transportStore: core.transportStore,
      }),
      createCodingProgressActivities({
        runInTx: core.runInTx,
        transportStore: core.transportStore,
        channelActions: transport.channelActions,
        taskConversation: async (taskId) =>
          (await core.runInTx((tx) => core.codingStore.getTask(tx, taskId)))?.conversationId ??
          null,
      }),
      createCodingFailureNoticeActivities({
        runInTx: core.runInTx,
        transportStore: core.transportStore,
        agentStore: core.agentStore,
        codingStore: core.codingStore,
        channelActions: transport.channelActions,
      }),
      createSkillDeployOutcomeActivities({
        runInTx: core.runInTx,
        transportStore: core.transportStore,
        channelActions: transport.channelActions,
        skillRunner,
      }),
      createSkillRunReturnedActivities({
        runInTx: core.runInTx,
        agentStore: core.agentStore,
        transportStore: core.transportStore,
        channelActions: transport.channelActions,
        skillRunner,
        isSomeoneThere,
        idleTimeoutMs: timing.idleTimeoutMs,
        clock: () => new Date(),
      }),
      createSkillDraftActivities({
        runInTx: core.runInTx,
        draftStore: core.skillDraftStore,
        codingStore: core.codingStore,
        skillStore: core.skillStore,
        secretsStore: core.secretsStore,
        owedEvents: core.owedEventStore,
        relay: owedRelay,
        skillRunner,
        sandboxAvailable: sandbox.codingSandbox !== null,
        skillsRepoPath: env.COGMO_SKILLS_PATH,
        githubRequestTimeoutMs: GITHUB_REQUEST_TIMEOUT_MS,
        ...(opts.octokitFactory && { octokitFactory: opts.octokitFactory }),
        postCard: (draftId) =>
          postDraftCard(
            {
              runInTx: core.runInTx,
              draftStore: core.skillDraftStore,
              codingStore: core.codingStore,
              transportStore: core.transportStore,
              secretsStore: core.secretsStore,
              skillRunner,
              channelActions: transport.channelActions,
              proxied: egressListener !== null,
            },
            draftId,
          ),
      }),
      createPipelineGatePromptActivities({
        runInTx: core.runInTx,
        transportStore: core.transportStore,
        channelActions: transport.channelActions,
        loadGateQuestion: (args) =>
          loadGateQuestion({ runInTx: core.runInTx, runStore: core.pipelineRunStore }, args),
      }),
    ),
  ];

  return {
    temporalActivities,
    adapters: transport.adapters,
    liveness,
    mcpRegistry,
    webTransport: transport.webTransport,
    directTransport: transport.directTransport,
    webStreamRegistry: transport.webStreamRegistry,
    codingStreams: coding.codingStreamingRegistry,
    owedRelay,
  };
}
