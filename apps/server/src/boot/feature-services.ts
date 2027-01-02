/**
 * The services each feature gives a turn's tools, beside the memory, files and
 * core memory the turn has of its own. A new feature's service is added here.
 */

import type { CodingService, DelegatingTurn } from "../agent/coding/service.js";
import { type TurnPipelinesDeps, turnPipelines } from "../agent/pipeline/turn-pipelines.js";
import { createSchedulingService } from "../agent/scheduling/scheduling-service.js";
import type { FeatureServicesFor } from "../agent/turn-service.js";
import { env } from "../env.js";
import { requestDraft } from "../skills/draft/request-draft.js";
import type { SkillRunner } from "../skills/runner.js";
import { createSkillsService } from "../skills/skills-service.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { adapterModules } from "../transport/adapters/index.js";
import type { ChannelActions } from "../transport/channel-actions.js";
import { postQuestion, questionReached } from "../transport/post-question.js";
import type { IsSomeoneThere } from "../transport/someone-there.js";
import type { CoreDeps } from "./stages.js";

export interface FeatureServicesWiring {
  publisher: EventPublisher;
  owedRelay: Pick<OwedEventRelay, "wake">;
  channelActions: ChannelActions;
  isSomeoneThere: IsSomeoneThere;
  codingServiceFactory: (turn: DelegatingTurn) => CodingService;
  skillRunner: SkillRunner;
  /** Whether a skill draft's coding task has a sandbox to run in. */
  codingSandboxConfigured: boolean;
}

export function createFeatureServices(
  core: CoreDeps,
  wiring: FeatureServicesWiring,
): FeatureServicesFor {
  const { publisher, owedRelay, channelActions, isSomeoneThere, skillRunner } = wiring;
  const draftDeps = {
    runInTx: core.runInTx,
    draftStore: core.skillDraftStore,
    codingStore: core.codingStore,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    ownerUserId: core.user.id,
    sandboxConfigured: wiring.codingSandboxConfigured,
    userTimezone: env.USER_TIMEZONE,
  };
  const pipelineDeps: TurnPipelinesDeps = {
    runInTx: core.runInTx,
    pipelineStore: core.pipelineStore,
    runStore: core.pipelineRunStore,
    agentStore: core.agentStore,
    transportStore: core.transportStore,
    isSomeoneThere,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    resolveProvider: core.resolveProvider,
    gateChannelTypes: new Set(
      adapterModules
        .filter((module) => module.questions === true)
        .map((module) => module.channelType),
    ),
    postActivation: async (args) =>
      questionReached(
        await postQuestion(
          { runInTx: core.runInTx, transportStore: core.transportStore, channelActions },
          // No row says which conversation asked to activate a version.
          {
            ...args,
            listed: false,
            ids: { question: "pipeline_activation", conversationId: args.conversationId },
          },
        ),
      ),
  };

  return (turn) => {
    const { conversationId, userId, profileId } = turn;
    const pipelines = turnPipelines(pipelineDeps, turn);
    return {
      coding: wiring.codingServiceFactory({
        conversationId,
        profileId,
        spokenOrigin: turn.spokenOrigin,
      }),
      skills: createSkillsService({
        runner: skillRunner,
        requestDraft: (args) => requestDraft(draftDeps, args),
        publisher,
        conversationId,
        origin: { userId, profileId },
      }),
      scheduling: createSchedulingService({
        runInTx: core.runInTx,
        agentStore: core.agentStore,
        userId,
        profileId,
        profilePrivate: turn.profile?.private === true,
        spokenOrigin: turn.spokenOrigin,
        mayBeShown: turn.mayBeShown,
        defaultTimezone: env.USER_TIMEZONE,
      }),
      ...(pipelines !== undefined && { pipelines }),
    };
  };
}
