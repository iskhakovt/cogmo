/**
 * Transport: the session timing every channel shares, the channel adapters,
 * the delivery router, the web UI's Transport, and the boundary hold's
 * activities.
 */

import { planQuestions, waitingPlans } from "../agent/coding/plan-question.js";
import type { CodingStreamingRegistry } from "../agent/coding/streaming-registry.js";
import type { CompactConversationResult } from "../agent/conversation/compact-conversation.js";
import type { DebounceConfig } from "../agent/debounce.js";
import type { TriggerReflectionResult } from "../agent/evolution/index.js";
import { waitingGates } from "../agent/pipeline/gate-question.js";
import { activationQuestions, gateQuestions } from "../agent/pipeline/pipeline-questions.js";
import { env } from "../env.js";
import type { McpRegistryImpl } from "../mcp/registry.js";
import { toolQuestions } from "../mcp/tool-question.js";
import { deployQuestions } from "../skills/deploy/deploy-question.js";
import { waitingDeploys } from "../skills/deploy/waiting-deploys.js";
import { draftQuestion } from "../skills/draft/draft-question.js";
import type { SkillRunnerImpl } from "../skills/runner.js";
import type { EventPublisher } from "../temporal/event-publisher.js";
import type { OwedEventRelay } from "../temporal/owed/relay.js";
import { WebStreamRegistry } from "../transport/adapters/web/stream-registry.js";
import {
  type BoundaryActivities,
  createBoundaryActivities,
} from "../transport/boundary/activities.js";
import { type ChannelActions, createChannelActions } from "../transport/channel-actions.js";
import { createDeliveryRouter } from "../transport/delivery-router.js";
import { DirectAppendQueue } from "../transport/direct/append-queue.js";
import { DirectReplySignal } from "../transport/direct/reply-signal.js";
import { startChannels } from "../transport/registry.js";
import { createTransport, type Transport } from "../transport/transport.js";
import type { CoreDeps } from "./stages.js";

export interface SessionTiming {
  idleTimeoutMs: number;
  debounceConfig: DebounceConfig;
}

export function sessionTiming(): SessionTiming {
  return {
    idleTimeoutMs: env.SESSION_IDLE_TIMEOUT_MINUTES * 60 * 1000,
    debounceConfig: {
      idleTimeoutMs: env.DEBOUNCE_IDLE_SECONDS * 1000,
      maxWaitMs: env.DEBOUNCE_MAXWAIT_SECONDS * 1000,
    },
  };
}

/** What every Transport drives besides the stores. */
export interface TransportWiring {
  publisher: EventPublisher;
  owedRelay: Pick<OwedEventRelay, "wake">;
  idleTimeoutMs: number;
  skillRunner: SkillRunnerImpl;
  mcpRegistry: McpRegistryImpl;
  codingStreamingRegistry: CodingStreamingRegistry;
  triggerReflection: (conversationId: string) => Promise<TriggerReflectionResult>;
  compactConversation: (conversationId: string) => Promise<CompactConversationResult>;
}

/** Start the channel adapters, then the delivery router and web Transport over them. */
export async function startTransport(core: CoreDeps, wiring: TransportWiring) {
  // Bridge between the WebUiAdapter (streamed turns) and the UI server's SSE
  // routes (open tab connections) — one shared instance, both sides below.
  const webStreamRegistry = new WebStreamRegistry();
  // Wakes the Direct reply polls when the Direct adapter writes an entry:
  // the adapter's Transport and the ingress's share it.
  const directReplySignal = new DirectReplySignal();
  // Queues each Direct client's feed appends, whichever Transport writes them.
  const directAppendQueue = new DirectAppendQueue();

  const planDeps = {
    runInTx: core.runInTx,
    codingStore: core.codingStore,
    agentStore: core.agentStore,
    owedEvents: core.owedEventStore,
    relay: wiring.owedRelay,
  };
  const gateDeps = {
    runInTx: core.runInTx,
    publisher: wiring.publisher,
    runStore: core.pipelineRunStore,
    agentStore: core.agentStore,
  };
  const deployDeps = {
    ownerUserId: core.user.id,
    runInTx: core.runInTx,
    skillRunner: wiring.skillRunner,
    skillStore: core.skillStore,
    draftStore: core.skillDraftStore,
    agentStore: core.agentStore,
    relay: wiring.owedRelay,
  };
  const toolDeps = { ownerUserId: core.user.id, mcpRegistry: wiring.mcpRegistry };
  // What every channel's Transport and the web UI's share.
  const transportDeps = {
    defaultUserId: core.user.id,
    defaultProfileId: core.profile.id,
    runInTx: core.runInTx,
    transportStore: core.transportStore,
    agentStore: core.agentStore,
    codingStore: core.codingStore,
    secretsStore: core.secretsStore,
    reposDir: env.COGMO_REPOS_DIR,
    skillRunner: wiring.skillRunner,
    skillDraftStore: core.skillDraftStore,
    mcpRegistry: wiring.mcpRegistry,
    triggerReflection: wiring.triggerReflection,
    compactConversation: wiring.compactConversation,
    questions: new Map([
      ...planQuestions({ ...planDeps, answeredFrom: "chat" }),
      ...draftQuestion({
        runInTx: core.runInTx,
        draftStore: core.skillDraftStore,
        codingStore: core.codingStore,
        owedEvents: core.owedEventStore,
        relay: wiring.owedRelay,
      }),
      ...deployQuestions({ ...deployDeps, answeredFrom: "chat" }),
      ...toolQuestions({ ...toolDeps, answeredFrom: "chat" }),
      ...gateQuestions({ ...gateDeps, answeredFrom: "chat" }),
      ...activationQuestions({ runInTx: core.runInTx, store: core.pipelineStore }),
    ]),
    publisher: wiring.publisher,
    owedEvents: core.owedEventStore,
    owedRelay: wiring.owedRelay,
    attachments: core.attachmentStore,
    directReplySignal,
    directAppendQueue,
    idleTimeoutMs: wiring.idleTimeoutMs,
  };

  const {
    adapters,
    unsupported: unsupportedChannels,
    adapterMap,
  } = await startChannels({
    ...transportDeps,
    publisher: wiring.publisher,
    webStream: webStreamRegistry,
    codingStreamingRegistry: wiring.codingStreamingRegistry,
    boundary: {
      promptTimeoutMs: env.BOUNDARY_PROMPT_TIMEOUT_SECONDS * 1000,
      minUserTurns: env.BOUNDARY_PROMPT_MIN_USER_TURNS,
    },
  });

  const deliveryRouter = createDeliveryRouter({
    runInTx: core.runInTx,
    agentStore: core.agentStore,
    adapters: adapterMap,
    transportStore: core.transportStore,
  });

  // Web-scoped Transport the UI server's oRPC layer drives directly — distinct
  // from the inert Transport startChannels builds for the placeholder web
  // adapter. Scoped to the web channel's fixed/wildcard identity -> the owner.
  const webChannel = await core.runInTx((tx) => core.transportStore.getChannelByType(tx, "web"));
  const webTransport: Transport | null = webChannel
    ? createTransport({
        ...transportDeps,
        channelId: webChannel.id,
        // Tabs watch the whole conversation, not just turns they sent.
        sessionReceive: "all",
        // The pages list what waits for an answer, and answer nothing else.
        waitingQuestions: [
          waitingPlans({ codingStore: core.codingStore }),
          waitingGates({ runStore: core.pipelineRunStore }),
        ],
        ownerQuestions: [
          () => waitingDeploys(wiring.skillRunner),
          () => wiring.mcpRegistry.waitingToolChanges(),
        ],
        questions: new Map([
          ...planQuestions({ ...planDeps, answeredFrom: "page" }),
          ...gateQuestions({ ...gateDeps, answeredFrom: "page" }),
          ...deployQuestions({ ...deployDeps, answeredFrom: "page" }),
          ...toolQuestions({ ...toolDeps, answeredFrom: "page" }),
        ]),
      })
    : null;

  // The Direct channel's Transport behind the HTTP ingress; its sessions are
  // private and source-routed, as the adapter's are.
  const directChannel = await core.runInTx((tx) =>
    core.transportStore.getChannelByType(tx, "direct"),
  );
  const directTransport: Transport | null = directChannel
    ? createTransport({ ...transportDeps, channelId: directChannel.id })
    : null;

  return {
    webStreamRegistry,
    adapters,
    unsupportedChannels,
    deliveryRouter,
    webTransport,
    directTransport,
    channelActions: createChannelActions(adapterMap),
  };
}

/** The boundary hold's activities, acting on the channels `startTransport` started. */
export function boundaryActivities(
  core: CoreDeps,
  owedRelay: Pick<OwedEventRelay, "wake">,
  channelActions: ChannelActions,
): BoundaryActivities {
  return createBoundaryActivities({
    runInTx: core.runInTx,
    transportStore: core.transportStore,
    agentStore: core.agentStore,
    owedEvents: core.owedEventStore,
    relay: owedRelay,
    defaultProfileId: core.profile.id,
    // Past the waiter's own window, so the janitor doesn't race it on a normal timeout.
    janitorGraceMs: env.BOUNDARY_PROMPT_TIMEOUT_SECONDS * 2 * 1000,
    channelActions,
  });
}
