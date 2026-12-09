/**
 * The Observer's Temporal function and its steps (design/observation.md →
 * Steps). `observerWorkflow` runs a fire on `conversation/idle`, one at a time
 * per conversation; `/reflect` runs the same fire over `createObserverCalls`
 * in-process. Each call loads what it needs by id, so no message text,
 * compartment description or memory content passes through workflow history.
 */

import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import { err, ok, type Result } from "neverthrow";
import type { Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import { type LlmProviderResolver, ProviderConfigError } from "../../llm/resolver.js";
import { withSignal } from "../../llm/with-signal.js";
import { logger } from "../../logger.js";
import type { MemoryProvider } from "../../memory/provider.js";
import { resultActivity } from "../../temporal/activity.js";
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
import { observeTurnCorrections } from "./observation/observe-turn-corrections.js";
import { observeTurnMemories } from "./observation/observe-turn-memories.js";
import { recordTurnAttempt } from "./observation/record-turn-attempt.js";
import { releaseHeldTurns } from "./observation/release-held-turns.js";
import type { ObserverLog } from "./observation/settled.js";
import { OBSERVER_STEP_DISPOSITIONS, type ObserverStepError } from "./observation/step-error.js";
import type { LoadedFire, ObserverCalls } from "./observer.js";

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

type ConfigError = Extract<ObserverStepError, { kind: "config" }>;

/** The provider for `model`, or `config` when it doesn't resolve; any other throw passes. */
async function providerFor(
  deps: ObserverDeps,
  model: string,
  cancel: Cancel,
): Promise<Result<LlmProvider, ConfigError>> {
  try {
    const { provider } = await deps.resolveProvider(model);
    return ok(cancel === null ? provider : withSignal(provider, cancel));
  } catch (error) {
    if (error instanceof ProviderConfigError) return err({ kind: "config" });
    throw error;
  }
}

/**
 * What a turn's step loads before the turn: the provider, and the
 * compartments. A failure here isn't the turn's, so it is returned as
 * `extraction_unavailable`, which leaves the turn uncounted.
 */
async function loadForTurn<T>(
  conversationId: string,
  load: () => Promise<Result<T, ConfigError>>,
): Promise<Result<T, ObserverStepError>> {
  try {
    return await load();
  } catch (error) {
    logger.warn({ err: error, conversationId }, "observer: a turn step's inputs didn't load");
    return err({ kind: "extraction_unavailable" });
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

/**
 * The steps, as calls `cancel` aborts. A call that can fail with an
 * `ObserverStepError` returns it as a `Result`, which `resultActivity`
 * converts once, on the workflow and on `/reflect` alike.
 */
function observerCalls(deps: ObserverDeps, cancel: Cancel): ObserverCalls {
  const { runInTx, agentStore: store } = deps;
  return {
    loadObserverFire: resultActivity(
      async ({
        conversationId,
      }: {
        conversationId: string;
      }): Promise<Result<LoadedFire, ConfigError>> => {
        const loaded = await runInTx(async (tx): Promise<LoadedFire> => {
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
        if (loaded.kind === "skipped") return ok(loaded);
        // A model with no routing row or a missing secret fails the fire.
        return (await providerFor(deps, loaded.model, null)).map(() => loaded);
      },
      OBSERVER_STEP_DISPOSITIONS,
    ),
    discoverCorrectionTurns: ({ conversationId, limit }) =>
      discoverTurns({ runInTx, store }, { conversationId, phase: "corrections", limit }),
    observeCorrectionTurn: resultActivity(
      async ({ model, ...args }: Parameters<ObserverCalls["observeCorrectionTurn"]>[0]) => {
        const provider = await loadForTurn(args.conversationId, () =>
          providerFor(deps, model, cancel),
        );
        if (provider.isErr()) return err(provider.error);
        return observeTurnCorrections({ provider: provider.value, model, runInTx, store }, args);
      },
      OBSERVER_STEP_DISPOSITIONS,
    ),
    recordObservationAttempt: (attempt) => recordTurnAttempt({ runInTx, store }, attempt),
    consolidateCorrectionRules: resultActivity(
      async ({ profileId, model }: Parameters<ObserverCalls["consolidateCorrectionRules"]>[0]) =>
        (await providerFor(deps, model, cancel)).asyncMap((provider) =>
          consolidateRules(profileId, { provider, model, runInTx, store }),
        ),
      OBSERVER_STEP_DISPOSITIONS,
    ),
    async discoverMemoryTurns({ fire, limit }) {
      const { released } = await releaseHeldTurns({ runInTx, store }, { fire });
      const plan = await discoverTurns(
        { runInTx, store },
        { conversationId: fire.conversationId, phase: "memories", limit },
      );
      return { ...plan, released };
    },
    observeMemoryTurn: resultActivity(
      async ({ model, ...args }: Parameters<ObserverCalls["observeMemoryTurn"]>[0]) => {
        const inputs = await loadForTurn(args.fire.conversationId, async () =>
          (await providerFor(deps, model, cancel)).asyncMap(async (provider) => ({
            provider,
            customCompartments: await loadCompartments(deps, args.fire.userId),
          })),
        );
        if (inputs.isErr()) return err(inputs.error);
        return observeTurnMemories(
          { ...inputs.value, model, runInTx, store, memory: deps.memory },
          args,
        );
      },
      OBSERVER_STEP_DISPOSITIONS,
    ),
    async loadPendingMemoryBatch({ fire, limit }) {
      const batch = await loadPendingBatch(fire, limit, { runInTx, store });
      return {
        ids: batch.pending.map((p) => p.id),
        deferredToFirstParty: batch.deferredToFirstParty,
      };
    },
    classifyPendingMemoryBatch: resultActivity(
      async ({ fire, model, ids }: Parameters<ObserverCalls["classifyPendingMemoryBatch"]>[0]) =>
        (await providerFor(deps, model, cancel)).asyncMap(async (provider) =>
          classifyPendingIds(
            {
              provider,
              model,
              customCompartments: await loadCompartments(deps, fire.userId),
              fire,
              runInTx,
              store,
            },
            { ids },
          ),
        ),
      OBSERVER_STEP_DISPOSITIONS,
    ),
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
 * Fails an activity without the message of what it threw, which can carry a
 * statement's bound parameters (a turn's facts, a rule's text): the worker
 * logs the error, and history keeps the step's name. A failure
 * `resultActivity` typed, whose message is its kind, and a cancellation pass
 * as they are.
 */
async function withoutContent<T>(step: keyof ObserverCalls, work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof ApplicationFailure || error instanceof CancelledFailure) throw error;
    logger.error({ err: error, step }, "observer: step failed");
    throw ApplicationFailure.create({ message: `${step} failed; the worker logged its error` });
  }
}

/**
 * The steps as activities. A call to a model or to Hindsight heartbeats and
 * aborts its model calls on the activity's cancellation.
 */
export function createObserverActivities(deps: ObserverDeps): ObserverCalls {
  const plain = observerCalls(deps, null);
  const cancellable = (signal: AbortSignal) => observerCalls(deps, signal);
  return {
    loadObserverFire: (args) => withoutContent("loadObserverFire", plain.loadObserverFire(args)),
    discoverCorrectionTurns: (args) =>
      withoutContent("discoverCorrectionTurns", plain.discoverCorrectionTurns(args)),
    observeCorrectionTurn: (args) =>
      heartbeating((signal) =>
        withoutContent("observeCorrectionTurn", cancellable(signal).observeCorrectionTurn(args)),
      ),
    recordObservationAttempt: (args) =>
      withoutContent("recordObservationAttempt", plain.recordObservationAttempt(args)),
    consolidateCorrectionRules: (args) =>
      heartbeating((signal) =>
        withoutContent(
          "consolidateCorrectionRules",
          cancellable(signal).consolidateCorrectionRules(args),
        ),
      ),
    discoverMemoryTurns: (args) =>
      withoutContent("discoverMemoryTurns", plain.discoverMemoryTurns(args)),
    observeMemoryTurn: (args) =>
      heartbeating((signal) =>
        withoutContent("observeMemoryTurn", cancellable(signal).observeMemoryTurn(args)),
      ),
    loadPendingMemoryBatch: (args) =>
      withoutContent("loadPendingMemoryBatch", plain.loadPendingMemoryBatch(args)),
    classifyPendingMemoryBatch: (args) =>
      heartbeating((signal) =>
        withoutContent(
          "classifyPendingMemoryBatch",
          cancellable(signal).classifyPendingMemoryBatch(args),
        ),
      ),
    retainPendingMemoryBatch: (args) =>
      heartbeating(() =>
        withoutContent("retainPendingMemoryBatch", plain.retainPendingMemoryBatch(args)),
      ),
    deletePendingMemoryBatch: (args) =>
      withoutContent("deletePendingMemoryBatch", plain.deletePendingMemoryBatch(args)),
    recordObserverEvent: (args) =>
      withoutContent("recordObserverEvent", plain.recordObserverEvent(args)),
  };
}
