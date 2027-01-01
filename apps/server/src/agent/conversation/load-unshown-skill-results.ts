import type { Transactor } from "../../db/index.js";
import { mayBeShown } from "../memory-access.js";
import { speakerOrigin } from "../memory-tags.js";
import type { AgentStore, Profile } from "../store/index.js";
import { SKILL_RESULTS_SHOWN, type UnshownSkillResults } from "../turn-context.js";
import { loadReaders } from "../turn-service.js";

/**
 * The scheduled skills' results the turn of user row `turnRowId` is told of:
 * the newest {@link SKILL_RESULTS_SHOWN}, and the older ones it counts. A
 * private profile's is for that profile alone, since the conversation can
 * change its profile while a turn of another is prepared; any other follows the
 * rule of a scheduled task, by the class of the profile its skill ran as. One
 * the turn isn't told of is not counted either, and waits for a turn that is.
 */
export async function loadUnshownSkillResults(
  deps: { runInTx: Transactor; agentStore: AgentStore },
  args: {
    conversationId: string;
    userId: string;
    turnRowId: string;
    profileId: string;
    /** The turn's profile as it was loaded with its tools. */
    profile: Profile | undefined;
  },
): Promise<UnshownSkillResults> {
  const { conversationId, userId, turnRowId, profileId, profile } = args;
  return deps.runInTx(async (tx) => {
    // In the results' snapshot, so none is judged by rules older than it.
    const { readers, classes } = await loadReaders(tx, deps, userId, profile);
    const unshown = await deps.agentStore.listUnshownSkillResults(tx, {
      conversationId,
      turnRowId,
    });
    const told = unshown
      .filter(({ ranAs }) => ranAs.id === profileId || !ranAs.private)
      .filter(({ ranAs }) => {
        const origin = speakerOrigin(ranAs, userId);
        return readers.every((reader) => mayBeShown(reader, origin, classes));
      })
      .map(({ id }) => id);
    const latest = told.slice(-SKILL_RESULTS_SHOWN);
    return {
      latest: latest.length === 0 ? [] : await deps.agentStore.getSkillResults(tx, latest),
      older: told.slice(0, -SKILL_RESULTS_SHOWN),
    };
  });
}
