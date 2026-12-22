import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { ToolDefinition } from "../../llm/types.js";
import type { MemoryProvider } from "../../memory/provider.js";
import type { SkillRunner } from "../../skills/runner.js";
import { createSkillsService } from "../../skills/skills-service.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { CodingService } from "../coding/service.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import type { FileWorkspace } from "../files.js";
import { createPipelinesService } from "../pipeline/pipelines-service.js";
import type { PipelineRunStore, PipelineStore } from "../pipeline/store/index.js";
import { PIPELINE_TOOL_NAMES } from "../pipeline/tools.js";
import { createSchedulingService } from "../scheduling/scheduling-service.js";
import type { Service } from "../service.js";
import type { AgentStore, Profile } from "../store/index.js";
import type { TurnBatchSource } from "../store/turns.js";
import { buildTurnService, type RetainWriter } from "../turn-service.js";

export interface ChatTurnServiceDeps {
  runInTx: Transactor;
  /** What the turn's skills service emits through. */
  publisher: EventPublisher;
  /** Where a run `start_pipeline` opens owes its first stage. */
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  agentStore: AgentStore;
  transportStore: TransportStore;
  memory: MemoryProvider;
  fileWorkspace: FileWorkspace;
  resolveProvider: LlmProviderResolver;
  userTimezone: string;
  codingServiceFactory?: (conversationId: string) => CodingService;
  skillRunner?: SkillRunner;
  pipelineStore?: PipelineStore;
  pipelineRunStore?: PipelineRunStore;
  pipelineGateChannelTypes?: ReadonlySet<string>;
}

export interface ChatTurnServiceArgs {
  /** The turn's source: a `pipeline` turn gets no `pipelines` namespace. */
  batchSource: TurnBatchSource;
  conversationId: string;
  userId: string;
  profileId: string;
  profile: Profile | undefined;
  coreMemoryScope: CoreMemoryScope;
  /** The turn snapshot's model, which the pipeline compiler runs on. */
  model: string;
  /** The turn's offered tools, which a pipeline stage's tool-globs are validated against. */
  toolDefs: ReadonlyArray<ToolDefinition>;
  /** Where `memory.stageRetain` writes its row (`RetainWriter`). */
  retainWriter: RetainWriter;
}

/**
 * The scoped `Service` a turn's tools run against, with every namespace a chat
 * turn exposes; a pipeline stage's turn defines, activates and starts no
 * pipeline (design/pipelines.md → Safety). Bare body, on every invocation: services hold handlers,
 * not state.
 */
export async function buildChatTurnService(
  deps: ChatTurnServiceDeps,
  args: ChatTurnServiceArgs,
): Promise<Service> {
  const { conversationId, userId, profileId } = args;
  const codingService = deps.codingServiceFactory?.(conversationId);
  const skillsService = deps.skillRunner
    ? createSkillsService({
        runner: deps.skillRunner,
        publisher: deps.publisher,
        conversationId,
        origin: { userId, profileId },
      })
    : undefined;
  // Scheduling service is scoped per-turn to (userId, profileId)
  // so `schedule_task` / `list_tasks` / `remove_task` can't leak
  // across users. Always constructed when handle-message runs —
  // unlike coding/skills there's no env-gated absence.
  const schedulingService = createSchedulingService({
    runInTx: deps.runInTx,
    agentStore: deps.agentStore,
    userId,
    profileId,
    defaultTimezone: deps.userTimezone,
  });
  // Pipelines service compiles on the conversation's current model and
  // validates stage tool-globs against this turn's composed tool list,
  // so a definition can't allowlist a tool the profile can't see. The
  // pipeline tools themselves are excluded — a run defining/activating
  // pipelines mid-run is a self-modification surface the
  // preview/confirm gate exists to prevent.
  const pipelineStore = match(args.batchSource)
    .with("user", "scheduled", () => deps.pipelineStore)
    .with("pipeline", () => undefined)
    .exhaustive();
  const pipelinesService = pipelineStore
    ? createPipelinesService({
        runInTx: deps.runInTx,
        store: pipelineStore,
        userId,
        resolveProvider: deps.resolveProvider,
        model: args.model,
        validation: {
          availableTools: args.toolDefs
            .map((d) => d.name)
            .filter((name) => !PIPELINE_TOOL_NAMES.includes(name)),
          knownEventSources: [],
        },
        ...(deps.pipelineRunStore !== undefined && {
          run: {
            deps: {
              runInTx: deps.runInTx,
              pipelineStore,
              runStore: deps.pipelineRunStore,
              agentStore: deps.agentStore,
              transportStore: deps.transportStore,
              owedEvents: deps.owedEvents,
              relay: deps.relay,
              gateChannelTypes: deps.pipelineGateChannelTypes ?? new Set<string>(),
            },
            profileId,
          },
        }),
      })
    : undefined;
  // Scoped service for this turn — must precede auto-recall so the recall
  // goes through the same `memoryScope` ACL filter every other memory
  // operation does.
  return buildTurnService(
    {
      runInTx: deps.runInTx,
      agentStore: deps.agentStore,
      memory: deps.memory,
      fileWorkspace: deps.fileWorkspace,
    },
    {
      conversationId,
      userId,
      profile: args.profile,
      coreMemoryScope: args.coreMemoryScope,
      coding: codingService,
      skills: skillsService,
      scheduling: schedulingService,
      pipelines: pipelinesService,
      retainWriter: args.retainWriter,
    },
  );
}
