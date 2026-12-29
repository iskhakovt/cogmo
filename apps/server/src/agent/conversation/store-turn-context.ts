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
 * row's text (see `insertOrRecoverTurnContext`). The skill results the stored
 * context names are marked shown with it, so no later turn repeats one.
 */
export async function storeTurnContext(
  deps: StoreTurnContextDeps,
  args: Omit<TurnContextInput, "context" | "coreMemoryUpdates"> & {
    /** The turn-starting user row the context leads. */
    messageId: string;
    context: Omit<TurnContext, "announcedCoreMemoryBlocks" | "skillResultIds"> & {
      authority: TurnContextAuthority;
    };
    coreMemoryUpdates: { scope: CoreMemoryScope; blocks: ReadonlyArray<CoreMemoryChange> };
  },
): Promise<string> {
  const [firstResult, ...otherResults] = args.skillResults ?? [];
  const context: TurnContext = {
    ...args.context,
    ...(firstResult && { skillResultIds: [firstResult.id, ...otherResults.map((r) => r.id)] }),
    announcedCoreMemoryBlocks: args.coreMemoryUpdates.blocks.map(
      ({ profileClass, key, updatedAt }) => ({ profileClass, key, updatedAt }),
    ),
  };
  const stored = await deps.runInTx(async (tx) => {
    const row = await deps.agentStore.insertOrRecoverTurnContext(tx, {
      messageId: args.messageId,
      rendered: renderTurnContext({ ...args, context }),
      context,
    });
    const { skillResultIds } = row.context;
    if (skillResultIds !== undefined) {
      await deps.agentStore.markSkillResultsShown(tx, {
        ids: skillResultIds,
        messageId: args.messageId,
      });
    }
    return row;
  });
  return stored.rendered;
}
