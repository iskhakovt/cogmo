import type { Transactor } from "../../db/index.js";
import type { CoreMemoryScope } from "../core-memory/scope.js";
import type { NoticeStore, TranscriptStore } from "../store/index.js";
import type { CoreMemoryChange } from "../system-prompt-snapshot.js";
import {
  renderTurnContext,
  type TurnContext,
  type TurnContextAuthority,
  type TurnContextInput,
  type TurnNotices,
  type UnshownNotices,
} from "../turn-context.js";

export interface StoreTurnContextDeps {
  runInTx: Transactor;
  agentStore: TranscriptStore & Pick<NoticeStore, "markNoticesShown">;
}

/**
 * Render and store a turn's context, recording each block
 * `coreMemoryUpdates` announces with the version it shows; returns the stored
 * row's text (see `insertOrRecoverTurnContext`). The notices a new
 * context shows or counts are marked shown with it, so no later turn repeats one.
 */
export async function storeTurnContext(
  deps: StoreTurnContextDeps,
  args: Omit<TurnContextInput, "context" | "coreMemoryUpdates"> & {
    /** The turn-starting user row the context leads. */
    messageId: string;
    context: Omit<
      TurnContext,
      | "announcedCoreMemoryBlocks"
      | "skillResultIds"
      | "olderSkillResults"
      | "codingFailureIds"
      | "olderCodingFailures"
    > & {
      authority: TurnContextAuthority;
    };
    coreMemoryUpdates: { scope: CoreMemoryScope; blocks: ReadonlyArray<CoreMemoryChange> };
  },
): Promise<string> {
  const { skillResults, codingFailures } = args.notices ?? NO_NOTICES;
  const skillResultIds = idsOf(skillResults.latest);
  const codingFailureIds = idsOf(codingFailures.latest);
  const context: TurnContext = {
    ...args.context,
    ...(skillResultIds && { skillResultIds }),
    ...(skillResults.older.length > 0 && { olderSkillResults: skillResults.older.length }),
    ...(codingFailureIds && { codingFailureIds }),
    ...(codingFailures.older.length > 0 && { olderCodingFailures: codingFailures.older.length }),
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
    const shown = [skillResults, codingFailures].flatMap(({ older, latest }) => [
      ...older,
      ...latest.map(({ id }) => id),
    ]);
    // A recovered context's notices were marked in the transaction that stored it.
    if (kind === "new" && shown.length > 0) {
      await deps.agentStore.markNoticesShown(tx, {
        messageId: args.messageId,
        ids: shown,
      });
    }
    return row;
  });
  return stored.rendered;
}

const NO_NOTICES: TurnNotices = {
  skillResults: { latest: [], older: [] },
  codingFailures: { latest: [], older: [] },
};

function idsOf(latest: UnshownNotices["latest"]): [string, ...string[]] | undefined {
  const [first, ...others] = latest;
  return first && [first.id, ...others.map(({ id }) => id)];
}
