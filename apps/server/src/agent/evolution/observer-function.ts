/**
 * The Observer's Temporal functions and its steps (design/observation.md →
 * Steps). `observerWorkflow` runs a fire on `conversation/idle` and each
 * follow-up on `observer/backlog`; `/reflect` runs the same fire over `createObserverCalls`
 * in-process. Each call loads what it needs by id, so no message text,
 * profile class, custom compartment name or description, or memory content passes through workflow history.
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
import { loggableError } from "../../util/loggable-error.js";
import { admitsFirstParty } from "../core-memory/scope.js";
import type { AgentStore } from "../store/index.js";
import { consolidateRules } from "./consolidate-rules.js";
import {
  classifyPendingIds,
  loadPendingBatch,
  type ObserverFire,
  retainClassifiedPending,
  type StoredCompartment,
} from "./drain-pending-memories.js";
import { discoverTurns } from "./observation/discover-turns.js";
import { observeTurnCorrections } from "./observation/observe-turn-corrections.js";
import { observeTurnMemories } from "./observation/observe-turn-memories.js";
import { recordTurnAttempt } from "./observation/record-turn-attempt.js";
import { releaseHeldTurns } from "./observation/release-held-turns.js";
import type { ObserverLog } from "./observation/settled.js";
import { OBSERVER_STEP_DISPOSITIONS, type ObserverStepError } from "./observation/step-error.js";
import type { LoadedFire, ObserverCalls } from "./observer.js";

/**
 * The Observer's functions. `observer` and `observer-backlog` run the same
 * workflow, one fire at a time per conversation on the lane they share;
 * `observer-backlog-delay` holds a delayed follow-up, on no lane, so a sleeping
 * one keeps no other fire waiting (design/observation.md → Follow-ups).
 */
export function observerFunctions(): ReadonlyArray<RegisteredFunction> {
  return [
    defineFunction({
      id: "observer",
      trigger: "conversation/idle",
      workflowType: "observerWorkflow",
      concurrency: { scope: "observer", key: (data) => data.conversationId, limit: 1 },
    }),
    defineFunction({
      id: "observer-backlog",
      trigger: "observer/backlog",
      workflowType: "observerWorkflow",
      concurrency: { scope: "observer", key: (data) => data.conversationId, limit: 1 },
    }),
    defineFunction({
      id: "observer-backlog-delay",
      trigger: "observer/backlog-delayed",
      workflowType: "observerBacklogDelayWorkflow",
    }),
  ];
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
  /** The user's IANA time zone, for the date a turn's facts are read against. */
  timezone: string;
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
 * What a turn's step loads before the turn: the provider and, for its
 * memories, the compartments and the profile's class. A failure here isn't the turn's, so it is returned as
 * `extraction_unavailable`, which leaves the turn uncounted.
 */
async function loadForTurn<T>(
  conversationId: string,
  load: () => Promise<Result<T, ConfigError>>,
): Promise<Result<T, ObserverStepError>> {
  try {
    return await load();
  } catch (error) {
    logger.error(
      { err: loggableError(error), conversationId },
      "observer: a turn step's inputs didn't load",
    );
    return err({ kind: "extraction_unavailable" });
  }
}

/** The user's compartments as the prompts take them, with their ids. */
function loadCompartments(
  deps: ObserverDeps,
  userId: string,
): Promise<ReadonlyArray<StoredCompartment>> {
  return deps.runInTx(async (tx) =>
    (await deps.agentStore.listCustomCompartments(tx, userId)).map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
    })),
  );
}

/** The profile's class: a `profile_class:<class>` tag on every fact a turn retains. */
async function loadProfileClass(deps: ObserverDeps, profileId: string): Promise<string | null> {
  const profile = await deps.runInTx((tx) => deps.agentStore.getProfile(tx, profileId));
  // Untagged facts would escape the class's isolation, so a missing profile is no class of null.
  if (!profile) throw new Error(`profile ${profileId} is missing`);
  return profile.profileClass;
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
          if (profile.private) return { kind: "skipped", reason: "private_profile" } as const;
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
            profileClass: await loadProfileClass(deps, args.fire.profileId),
          })),
        );
        if (inputs.isErr()) return err(inputs.error);
        const { profileClass, ...loaded } = inputs.value;
        return observeTurnMemories(
          {
            ...loaded,
            model,
            runInTx,
            store,
            memory: deps.memory,
            timezone: deps.timezone,
          },
          { ...args, profileClass },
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
      runId,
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
          runId: runId ?? null,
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
 * The steps as activities. A call to a model or to Hindsight heartbeats and
 * aborts its model calls on the activity's cancellation.
 */
export function createObserverActivities(deps: ObserverDeps): ObserverCalls {
  const plain = observerCalls(deps, null);
  const cancellable = (signal: AbortSignal) => observerCalls(deps, signal);
  return {
    ...plain,
    observeCorrectionTurn: (args) =>
      heartbeatingStep("observeCorrectionTurn", (signal) =>
        cancellable(signal).observeCorrectionTurn(args),
      ),
    consolidateCorrectionRules: (args) =>
      heartbeatingStep("consolidateCorrectionRules", (signal) =>
        cancellable(signal).consolidateCorrectionRules(args),
      ),
    observeMemoryTurn: (args) =>
      heartbeatingStep("observeMemoryTurn", (signal) =>
        cancellable(signal).observeMemoryTurn(args),
      ),
    classifyPendingMemoryBatch: (args) =>
      heartbeatingStep("classifyPendingMemoryBatch", (signal) =>
        cancellable(signal).classifyPendingMemoryBatch(args),
      ),
    retainPendingMemoryBatch: (args) =>
      heartbeatingStep("retainPendingMemoryBatch", () => plain.retainPendingMemoryBatch(args)),
  };
}

/**
 * A heartbeating step whose throw after its cancellation is the cancellation:
 * once the activity's signal has aborted, an untyped throw (a model call cut
 * off mid-stream, a statement on a closed connection) fails as a message-free
 * `CancelledFailure`, which the worker reports as the cancellation, pause or
 * reset. The worker logs the throw; a typed failure passes unchanged.
 */
function heartbeatingStep<T>(step: string, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return heartbeating(async (signal) => {
    try {
      return await work(signal);
    } catch (error) {
      const passes = error instanceof ApplicationFailure || error instanceof CancelledFailure;
      if (!signal.aborted || passes) throw error;
      logger.warn(
        { err: loggableError(error), step },
        "observer: step threw after its cancellation",
      );
      throw new CancelledFailure(`${step} cancelled`);
    }
  });
}
