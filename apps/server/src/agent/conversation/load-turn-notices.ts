import type { Transactor } from "../../db/index.js";
import { mayBeShown } from "../memory-access.js";
import type { AgentStore, Profile, ToldKind } from "../store/index.js";
import { NOTICES_SHOWN, type TurnNotices, type UnshownNotices } from "../turn-context.js";
import { loadReaders } from "../turn-service.js";

/**
 * The notices the turn of user row `turnRowId` is told of: of each kind the
 * newest {@link NOTICES_SHOWN}, and the older ones it counts. A private
 * profile's is for that profile alone, since the conversation can change its
 * profile while a turn of another is prepared; any other follows the rule of a
 * scheduled task, by whose words it was written as holding. One the turn isn't
 * told of is not counted either, and waits for a turn that is.
 */
export async function loadTurnNotices(
  deps: { runInTx: Transactor; agentStore: AgentStore },
  args: {
    conversationId: string;
    userId: string;
    turnRowId: string;
    profileId: string;
    /** The turn's profile as it was loaded with its tools. */
    profile: Profile | undefined;
  },
): Promise<TurnNotices> {
  const { conversationId, userId, turnRowId, profileId, profile } = args;
  return deps.runInTx(async (tx) => {
    // In the notices' snapshot, so none is judged by rules older than it.
    const { readers, classes } = await loadReaders(tx, deps, userId, profile);
    const ofKind = async (kind: ToldKind): Promise<UnshownNotices> => {
      const unshown = await deps.agentStore.listUnshownNotices(tx, {
        conversationId,
        turnRowId,
        kind,
      });
      const told = unshown
        .filter(({ profile: madeFor }) => madeFor.id === profileId || !madeFor.private)
        .filter(({ origin }) => readers.every((reader) => mayBeShown(reader, origin, classes)))
        .map(({ id }) => id);
      const latest = told.slice(-NOTICES_SHOWN);
      return {
        latest: latest.length === 0 ? [] : await deps.agentStore.getToldNotices(tx, latest),
        older: told.slice(0, -NOTICES_SHOWN),
      };
    };
    return {
      skillResults: await ofKind("skill_result"),
      codingFailures: await ofKind("coding_failure"),
    };
  });
}
