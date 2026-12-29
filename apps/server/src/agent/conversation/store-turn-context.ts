import type { Transactor } from "../../db/index.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import type { TranscriptStore } from "../store/index.js";
import type { CoreMemoryChange } from "../system-prompt-snapshot.js";
import {
  renderTurnContext,
  type TurnContext,
  type TurnContextAuthority,
  type TurnContextInput,
} from "../turn-context.js";

export interface StoreTurnContextDeps {
  runInTx: Transactor;
  agentStore: TranscriptStore;
}

/**
 * Render and store a turn's context, recording each block
 * `coreMemoryUpdates` announces with the version it shows; returns the stored
 * row's text (see `insertOrRecoverTurnContext`). The skill results a new
 * context shows or counts are marked shown with it, so no later turn repeats one.
 */
export async function storeTurnContext(
  deps: StoreTurnContextDeps,
  args: Omit<TurnContextInput, "context" | "coreMemoryUpdates"> & {
    /** The turn-starting user row the context leads. */
    messageId: string;
    context: Omit<
      TurnContext,
      "announcedCoreMemoryBlocks" | "skillResultIds" | "olderSkillResults"
    > & {
      authority: TurnContextAuthority;
    };
    coreMemoryUpdates: { scope: CoreMemoryScope; blocks: ReadonlyArray<CoreMemoryChange> };
  },
): Promise<string> {
  const { skillResults } = args;
  const [firstResult, ...otherResults] = skillResults?.latest ?? [];
  const context: TurnContext = {
    ...args.context,
    ...(firstResult && { skillResultIds: [firstResult.id, ...otherResults.map((r) => r.id)] }),
    ...(skillResults && skillResults.older > 0 && { olderSkillResults: skillResults.older }),
    announcedCoreMemoryBlocks: args.coreMemoryUpdates.blocks.map(
      ({ profileClass, key, updatedAt }) => ({ profileClass, key, updatedAt }),
    ),
  };
  const stored = await deps.runInTx(async (tx) => {
    const { kind, row } = await deps.agentStore.insertOrRecoverTurnContext(tx, {
      messageId: args.messageId,
      rendered: renderTurnContext({ ...args, context }),
      context,
    });
    // A recovered context's results were marked in the transaction that stored it.
    if (kind === "new" && skillResults !== undefined && skillResults.latest.length > 0) {
      await deps.agentStore.markSkillResultsShown(tx, {
        conversationId: skillResults.conversationId,
        profileId: skillResults.profileId,
        messageId: args.messageId,
        ids: skillResults.latest.map((result) => result.id),
        older: skillResults.older > 0,
      });
    }
    return row;
  });
  return stored.rendered;
}
