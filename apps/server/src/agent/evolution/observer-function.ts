/**
 * The Observer's Temporal function and its steps (design/observation.md →
 * Steps). `observerWorkflow` runs a fire on `conversation/idle`, one at a time
 * per conversation; `/reflect` runs the same fire over `createObserverCalls`
 * in-process. Each call loads what it needs by id, so no message text,
 * compartment description or memory content passes through workflow history.
 */

import { ApplicationFailure } from "@temporalio/common";
import type { Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import { withSignal } from "../../llm/with-signal.js";
import { logger } from "../../logger.js";
import type { MemoryProvider } from "../../memory/provider.js";
import { defineFunction, type RegisteredFunction } from "../../temporal/flow/define.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import type { TransportStore } from "../../transport/store/index.js";
import { admitsFirstParty } from "../core-memory/scope.js";
import type { AgentStore } from "../store/index.js";
import { consolidateRules } from "./consolidate-rules.js";
import {
  classifyPendingIds,
  loadPendingBatch,
  type ObserverFire,
  retainClassifiedPending,
} from "./drain-pending-memories.js";
import type { CompartmentDefinition } from "./memory-extraction-schema.js";
import { discoverTurns } from "./observation/discover-turns.js";
import { ExtractionUnavailableError } from "./observation/failure.js";
import { observeTurnCorrections } from "./observation/observe-turn-corrections.js";
import { observeTurnMemories } from "./observation/observe-turn-memories.js";
import { recordTurnAttempt } from "./observation/record-turn-attempt.js";
import { releaseHeldTurns } from "./observation/release-held-turns.js";
import type { ObserverLog } from "./observation/settled.js";
import { isUnavailable } from "./observation/unavailable.js";
import type { ObserverCalls } from "./observer.js";

export function observerFunction(): RegisteredFunction {
  return defineFunction({
    id: "observer",
    trigger: "conversation/idle",
    workflowType: "observerWorkflow",
    concurrency: { key: (data) => data.conversationId, limit: 1 },
  });
}

export interface ObserverDeps {
  runInTx: Transactor;
  agentStore: AgentStore;
  /** The conversation's active channel types, which scope a new correction. */
  transportStore: Pick<TransportStore, "getActiveChannelTypes">;
  /** The extraction model's provider; its per-model cache amortizes the lookup across steps. */
  resolveProvider: LlmProviderResolver;
  // TODO: Route through Service.memory once retainBatch is on the Service interface (ACL boundary).
  // Currently called directly on the provider — safe because the Observer is a trusted internal consumer.
  memory: Pick<MemoryProvider, "retainBatch">;
}

/** The process logger as a fire's sequencing logs. */
export const observerLog: ObserverLog = {
  debug: (message, attrs) => logger.debug(attrs, message),
  info: (message, attrs) => logger.info(attrs, message),
  warn: (message, attrs) => logger.warn(attrs, message),
};

/** A call's cancellation: the activity's signal, or none in-process. */
type Cancel = AbortSignal | null;

async function providerFor(
  deps: ObserverDeps,
  model: string,
  cancel: Cancel,
): Promise<LlmProvider> {
  const { provider } = await deps.resolveProvider(model);
  return cancel === null ? provider : withSignal(provider, cancel);
}

/** A turn's provider: one that no longer resolves isn't the turn's failure. */
async function turnProviderFor(
  deps: ObserverDeps,
  model: string,
  cancel: Cancel,
): Promise<LlmProvider> {
  try {
    return await providerFor(deps, model, cancel);
  } catch (err) {
    throw new ExtractionUnavailableError(err);
  }
}

/** The user's compartments as the prompts take them. */
function loadCompartments(
  deps: ObserverDeps,
  userId: string,
): Promise<ReadonlyArray<CompartmentDefinition>> {
  return deps.runInTx(async (tx) =>
    (await deps.agentStore.listCustomCompartments(tx, userId)).map((c) => ({
      name: c.name,
      description: c.description,
    })),
  );
}

/** The steps, as calls `cancel` aborts. */
function observerCalls(deps: ObserverDeps, cancel: Cancel): ObserverCalls {
  const { runInTx, agentStore: store } = deps;
  return {
    async loadObserverFire({ conversationId }) {
      const loaded = await runInTx(async (tx) => {
        const conv = await store.getConversation(tx, conversationId);
        if (!conv) return { kind: "skipped", reason: "conversation_not_found" } as const;
        const profile = await store.getProfile(tx, conv.profileId);
        if (!profile) return { kind: "skipped", reason: "profile_not_found" } as const;
        const fire: ObserverFire = {
          conversationId,
          userId: conv.userId,
          profileId: conv.profileId,
          // The Observer runs on the profile's model, so it shows that model
          // only the rules the profile's turns see.
          seesUserRules: admitsFirstParty(profile),
        };
        return {
          kind: "fire",
          fire,
          model: profile.extractionModel ?? profile.model,
          profileClass: profile.profileClass,
          activeChannelTypes: await deps.transportStore.getActiveChannelTypes(tx, conversationId),
        } as const;
      });
      // A model with no routing row or a missing secret fails the fire.
      if (loaded.kind === "fire") await deps.resolveProvider(loaded.model);
      return loaded;
    },
    discoverCorrectionTurns: ({ conversationId, limit }) =>
      discoverTurns({ runInTx, store }, { conversationId, phase: "corrections", limit }),
    async observeCorrectionTurn({ model, ...args }) {
      const provider = await turnProviderFor(deps, model, cancel);
      return observeTurnCorrections({ provider, model, runInTx, store }, args);
    },
    recordObservationAttempt: (attempt) => recordTurnAttempt({ runInTx, store }, attempt),
    async consolidateCorrectionRules({ profileId, model }) {
      const provider = await providerFor(deps, model, cancel);
      return consolidateRules(profileId, { provider, model, runInTx, store });
    },
    async discoverMemoryTurns({ fire, limit }) {
      const { released } = await releaseHeldTurns({ runInTx, store }, { fire });
      const plan = await discoverTurns(
        { runInTx, store },
        { conversationId: fire.conversationId, phase: "memories", limit },
      );
      return { ...plan, released };
    },
    async observeMemoryTurn({ model, ...args }) {
      const provider = await turnProviderFor(deps, model, cancel);
      const customCompartments = await loadCompartments(deps, args.fire.userId);
      return observeTurnMemories(
        { provider, model, customCompartments, runInTx, store, memory: deps.memory },
        args,
      );
    },
    async loadPendingMemoryBatch({ fire, limit }) {
      const batch = await loadPendingBatch(fire, limit, { runInTx, store });
      return {
        ids: batch.pending.map((p) => p.id),
        deferredToFirstParty: batch.deferredToFirstParty,
      };
    },
    async classifyPendingMemoryBatch({ fire, model, ids }) {
      const provider = await providerFor(deps, model, cancel);
      const customCompartments = await loadCompartments(deps, fire.userId);
      return classifyPendingIds(
        { provider, model, customCompartments, fire, runInTx, store },
        { ids },
      );
    },
    retainPendingMemoryBatch: (args) =>
      retainClassifiedPending({ runInTx, store, memory: deps.memory }, args),
    deletePendingMemoryBatch: ({ ids }) => runInTx((tx) => store.deletePendingMemories(tx, ids)),
    recordObserverEvent: ({
      conversationId,
      userId,
      profileId,
      triggeredBy,
      outcome,
      durationMs,
    }) =>
      runInTx(async (tx) => {
        const stats = await store.getConversationStats(tx, conversationId);
        // Loaded by this fire's first step, and no code deletes conversations.
        if (stats === undefined) throw new Error(`conversation ${conversationId} is missing`);
        return store.recordEvolutionEvent(tx, {
          conversationId,
          userId,
          triggeredBy,
          payload: { ...outcome, messageCount: stats.messageCount, profileId, durationMs },
        });
      }),
  };
}

/** The steps as in-process calls: `/reflect`'s. */
export function createObserverCalls(deps: ObserverDeps): ObserverCalls {
  return observerCalls(deps, null);
}

/**
 * Keeps the name of a failure the turn didn't cause as the failure's type, so
 * the workflow tells it from one that counts against the turn.
 */
async function keepingUnavailable<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (err) {
    if (err instanceof Error && isUnavailable(err)) {
      throw ApplicationFailure.create({ type: err.name, message: err.message, cause: err });
    }
    throw err;
  }
}

/**
 * The steps as activities. A call to a model or to Hindsight heartbeats and
 * aborts its model calls on the activity's cancellation; a model that doesn't
 * resolve fails the fire without a retry.
 */
export function createObserverActivities(deps: ObserverDeps): ObserverCalls {
  const plain = observerCalls(deps, null);
  const cancellable = (signal: AbortSignal) => observerCalls(deps, signal);
  return {
    ...plain,
    async loadObserverFire(args) {
      try {
        return await plain.loadObserverFire(args);
      } catch (err) {
        if (err instanceof ProviderConfigError) {
          throw ApplicationFailure.nonRetryable(err.message, "ProviderConfigError");
        }
        throw err;
      }
    },
    observeCorrectionTurn: (args) =>
      heartbeating((signal) => keepingUnavailable(cancellable(signal).observeCorrectionTurn(args))),
    consolidateCorrectionRules: (args) =>
      heartbeating((signal) => cancellable(signal).consolidateCorrectionRules(args)),
    observeMemoryTurn: (args) =>
      heartbeating((signal) => keepingUnavailable(cancellable(signal).observeMemoryTurn(args))),
    classifyPendingMemoryBatch: (args) =>
      heartbeating((signal) => cancellable(signal).classifyPendingMemoryBatch(args)),
    retainPendingMemoryBatch: (args) => heartbeating(() => plain.retainPendingMemoryBatch(args)),
  };
}
