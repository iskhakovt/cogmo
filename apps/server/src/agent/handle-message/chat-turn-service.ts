import { match } from "ts-pattern";
import type { Transactor } from "../../db/index.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { MemoryProvider } from "../../memory/provider.js";
import type { SkillRunner } from "../../skills/runner.js";
import { createSkillsService, type RequestDraft } from "../../skills/skills-service.js";
import type { EventPublisher } from "../../temporal/event-publisher.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import type { OwedEventStore } from "../../temporal/store/index.js";
import type { IsSomeoneThere } from "../../transport/someone-there.js";
import type { TransportStore } from "../../transport/store/index.js";
import type { CodingService } from "../coding/service.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import type { FileWorkspace } from "../files.js";
import type { PipelineActivationRequest } from "../pipeline/activation-request.js";
import { createPipelinesService, type PostActivation } from "../pipeline/pipelines-service.js";
import type { StageTool } from "../pipeline/stage-tool-list.js";
import type { PipelineRunStore, PipelineStore } from "../pipeline/store/index.js";
import { createSchedulingService } from "../scheduling/scheduling-service.js";
import type { Service } from "../service.js";
import type { AgentStore, Profile } from "../store/index.js";
import type { TurnBatchSource } from "../store/turns.js";
import { buildTurnService, type RetainWriter, type SchedulingAccess } from "../turn-service.js";

export interface ChatTurnServiceDeps {
  runInTx: Transactor;
  /** What the turn's skills service emits through. */
  publisher: EventPublisher;
  /** Where a run `start_pipeline` opens owes its first stage. */
  owedEvents: Pick<OwedEventStore, "record">;
  relay: Pick<OwedEventRelay, "wake">;
  agentStore: AgentStore;
  transportStore: TransportStore;
  isSomeoneThere: IsSomeoneThere;
  memory: MemoryProvider;
  fileWorkspace: FileWorkspace;
  resolveProvider: LlmProviderResolver;
  userTimezone: string;
  codingServiceFactory?: (conversationId: string) => CodingService;
  skillRunner?: SkillRunner;
  /** Opens a skill's draft; with `skillRunner`, what the `skills` namespace needs. */
  requestSkillDraft?: RequestDraft;
  pipelineStore?: PipelineStore;
  pipelineRunStore?: PipelineRunStore;
  pipelineGateChannelTypes?: ReadonlySet<string>;
  /** Shows a conversation's chats the preview `activate_pipeline` asks about; `no_channel` where absent. */
  postPipelineActivation?: (args: {
    conversationId: string;
    request: PipelineActivationRequest;
  }) => ReturnType<PostActivation>;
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
  /** The turn's tools a pipeline stage may use, which a stage's tool list is validated against. */
  stageTools: ReadonlyArray<StageTool>;
  /** The turn's user row. */
  userMessageId: string;
  /** Where `memory.stageRetain` writes its row (`RetainWriter`). */
  retainWriter: RetainWriter;
}

/**
 * The scoped `Service` a turn's tools run against, with every namespace a chat
 * turn exposes; a pipeline stage's turn defines, activates and starts no
 * pipeline (design/pipelines.md → Safety). Each activity builds its own:
 * services hold handlers, not state.
 */
export async function buildChatTurnService(
  deps: ChatTurnServiceDeps,
  args: ChatTurnServiceArgs,
): Promise<Service> {
  const { conversationId, userId, profileId } = args;
  const codingService = deps.codingServiceFactory?.(conversationId);
  const skillsService =
    deps.skillRunner && deps.requestSkillDraft
      ? createSkillsService({
          runner: deps.skillRunner,
          requestDraft: deps.requestSkillDraft,
          publisher: deps.publisher,
          conversationId,
          origin: { userId, profileId },
        })
      : undefined;
  // Scheduling service is scoped per-turn to (userId, profileId)
  // so `schedule_task` / `list_tasks` / `remove_task` can't leak
  // across users. Always constructed when handle-message runs —
  // unlike coding/skills there's no env-gated absence.
  const schedulingService = (access: SchedulingAccess) =>
    createSchedulingService({
      ...access,
      runInTx: deps.runInTx,
      agentStore: deps.agentStore,
      userId,
      profileId,
      profilePrivate: args.profile?.private === true,
      defaultTimezone: deps.userTimezone,
    });
  // Pipelines service compiles on the conversation's current model and
  // validates stage tool lists against the tools of this turn a stage may
  // use, so a definition can't allowlist a tool the profile can't see or a
  // stage would be refused.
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
          availableTools: args.stageTools,
          knownEventSources: [],
        },
        postActivation: async (request) =>
          deps.postPipelineActivation?.({ conversationId, request }) ?? "no_channel",
        ...(deps.pipelineRunStore !== undefined && {
          run: {
            deps: {
              runInTx: deps.runInTx,
              pipelineStore,
              runStore: deps.pipelineRunStore,
              agentStore: deps.agentStore,
              transportStore: deps.transportStore,
              isSomeoneThere: deps.isSomeoneThere,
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
      userMessageId: args.userMessageId,
      coreMemoryScope: args.coreMemoryScope,
      coding: codingService,
      skills: skillsService,
      scheduling: schedulingService,
      pipelines: pipelinesService,
      retainWriter: args.retainWriter,
    },
  );
}
