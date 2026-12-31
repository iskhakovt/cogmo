/**
 * What holds one `prepareTurn` attempt to a turn no other attempt has
 * settled (design/turn-workflow.md → Activities → `prepareTurn`). The turn is
 * unsettled while it is `open` at the generation the attempt's build read,
 * with no `turn_inputs`: a pause and resume since settle it for the attempt.
 * Each write another turn or a rebuild reads is guarded: in its own
 * transaction, under the conversation's lock, which a turn's failure, a
 * pause and another attempt's freeze take too. Each provider call is fenced:
 * a read in a transaction of its own just before it, which a call already in
 * flight outlives. Once either finds the turn settled, every later guard and
 * fence stops the attempt with {@link PreparationFence.stop}, which the use
 * case turns into `superseded`.
 */

import type { Transaction, Transactor } from "../../db/index.js";
import type { LlmProvider } from "../../llm/provider.js";
import type { LlmProviderResolver } from "../../llm/resolver.js";
import type { MemoryProvider } from "../../memory/provider.js";
import type { VoiceBundle } from "../../voice/resolver.js";
import type { AgentStore } from "../store/index.js";
import type { TurnInputStore } from "../store/turn-inputs.js";
import type { TurnStore } from "../store/turns.js";

export interface PreparationFenceDeps {
  runInTx: Transactor;
  agentStore: Pick<TurnStore, "getTurn" | "lockConversationForTurn"> &
    Pick<TurnInputStore, "getTurnInputs"> &
    Pick<AgentStore, "getSummaryThrough">;
}

/** The writes a turn's preparation makes that the fence guards. */
type GuardedWrites = Pick<
  AgentStore,
  | "insertOrRecoverSummary"
  | "insertOrRecoverSystemPromptSnapshot"
  | "insertOrRecoverTurnContext"
  | "confirmTurnOrigin"
>;

export interface PreparationFence {
  /** What a guard or a fence throws once the turn is settled; the attempt's own. */
  stop: Error;
  /** Whether a guard, a fence or `shouldSummarize` found the turn settled. */
  superseded(): boolean;
  /**
   * `compactTurn`'s `shouldSummarize`: the fence before the summarization
   * call, which also declines a span whose cutoff holds another attempt's
   * summary. Declines rather than throws, so compaction abandons itself.
   */
  shouldSummarize(cutoff: string): Promise<boolean>;
  /**
   * In a write's transaction: take the conversation's lock and read whether
   * the turn is settled. A concurrent commit of either under that lock
   * serializes against it, so the transactor retries on a fresh snapshot.
   */
  settledUnderLock(tx: Transaction): Promise<boolean>;
  /** `store` with the writes the fence guards guarded. */
  guardWrites<S extends GuardedWrites>(store: S): S;
  /** `resolve`, whose providers' counts are fenced; the summarization call is `shouldSummarize`'s. */
  resolver(resolve: LlmProviderResolver): LlmProviderResolver;
  /** `bundle`, whose speech-to-text calls are fenced. */
  voice(bundle: VoiceBundle | undefined): VoiceBundle | undefined;
  /** `memory`, whose calls are fenced; a recall for a settled turn returns none. */
  memory(memory: MemoryProvider): MemoryProvider;
}

export function preparationFence(
  deps: PreparationFenceDeps,
  turn: { id: string; conversationId: string; pauses: number },
): PreparationFence {
  const stop = new Error("prepareTurn: another attempt settled the turn");
  let superseded = false;

  const settled = async (tx: Transaction): Promise<boolean> => {
    const current = await deps.agentStore.getTurn(tx, turn.id);
    const inputs = await deps.agentStore.getTurnInputs(tx, turn.id);
    return current?.status !== "open" || current.pauses !== turn.pauses || inputs !== undefined;
  };
  const settledNow = async (): Promise<boolean> => {
    if (!superseded) superseded = await deps.runInTx(settled);
    return superseded;
  };
  const check = async (): Promise<void> => {
    if (await settledNow()) throw stop;
  };
  const settledUnderLock = async (tx: Transaction): Promise<boolean> => {
    if (!superseded) {
      const locked = await deps.agentStore.lockConversationForTurn(tx, turn.conversationId);
      if (locked === undefined) {
        throw new Error(`prepareTurn: no conversation ${turn.conversationId}`);
      }
      superseded = await settled(tx);
    }
    return superseded;
  };
  const guard = async (tx: Transaction): Promise<void> => {
    if (await settledUnderLock(tx)) throw stop;
  };
  const fenced =
    <A extends unknown[], T>(call: (...args: A) => Promise<T>) =>
    async (...args: A): Promise<T> => {
      await check();
      return call(...args);
    };
  const fencedProvider = (provider: LlmProvider): LlmProvider => ({
    name: provider.name,
    chat: (params, options) => provider.chat(params, options),
    chatStream: (params, options) => provider.chatStream(params, options),
    countTokens: fenced((params) => provider.countTokens(params)),
    attachmentLimits: (contextWindow) => provider.attachmentLimits(contextWindow),
  });

  return {
    stop,
    superseded: () => superseded,
    shouldSummarize: async (cutoff) => {
      if (!superseded) {
        superseded = await deps.runInTx(
          async (tx) =>
            (await settled(tx)) ||
            (await deps.agentStore.getSummaryThrough(tx, turn.conversationId, cutoff)) !==
              undefined,
        );
      }
      return !superseded;
    },
    settledUnderLock,
    guardWrites: (store) => ({
      ...store,
      insertOrRecoverSummary: async (tx, row) => {
        await guard(tx);
        return store.insertOrRecoverSummary(tx, row);
      },
      insertOrRecoverSystemPromptSnapshot: async (tx, row) => {
        await guard(tx);
        return store.insertOrRecoverSystemPromptSnapshot(tx, row);
      },
      insertOrRecoverTurnContext: async (tx, row) => {
        await guard(tx);
        return store.insertOrRecoverTurnContext(tx, row);
      },
      confirmTurnOrigin: async (tx, turnId, origin) => {
        await guard(tx);
        return store.confirmTurnOrigin(tx, turnId, origin);
      },
    }),
    resolver: (resolve) => async (model) => {
      const resolved = await resolve(model);
      return { ...resolved, provider: fencedProvider(resolved.provider) };
    },
    voice: (bundle) => {
      if (bundle === undefined) return undefined;
      const { provider, model } = bundle.stt;
      return {
        ...bundle,
        stt: { model, provider: { name: provider.name, stt: fenced((p) => provider.stt(p)) } },
      };
    },
    memory: (memory) => ({
      name: memory.name,
      retain: fenced((...args: Parameters<MemoryProvider["retain"]>) => memory.retain(...args)),
      retainBatch: fenced((...args: Parameters<MemoryProvider["retainBatch"]>) =>
        memory.retainBatch(...args),
      ),
      // A settled turn recalls nothing rather than stopping here: recall's
      // caller degrades a failure to none, and would report the stop as one.
      // The attempt stops at its next fence or guard.
      recall: async (...args: Parameters<MemoryProvider["recall"]>) =>
        (await settledNow()) ? { memories: [] } : memory.recall(...args),
      reflect: fenced((...args: Parameters<MemoryProvider["reflect"]>) => memory.reflect(...args)),
    }),
  };
}
