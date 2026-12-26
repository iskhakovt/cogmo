import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { abortable } from "../../util/abortable.js";
import { loggableError } from "../../util/loggable-error.js";
import type { AgentStore } from "../store/index.js";

/** A send waits for the answer, and its delivery attempt has a timeout of its own. */
const READ_DEADLINE_MS = 2_000;

export interface PrivateProfileCheckDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "hasPrivateProfile">;
}

/**
 * Whether the installation has a private profile, for what one closes in
 * every profile (design/agents.md → Private Profiles). It reads the database
 * each time, so a mark another process sets, or the last private profile's
 * deletion, shows at the next call. It never rejects: a read that fails, or
 * takes longer than {@link READ_DEADLINE_MS}, answers yes, and while one that
 * ran out of time is still open so does every call, without a read of its own:
 * reads stuck in the database would otherwise use up the pool.
 */
export function createPrivateProfileCheck(deps: PrivateProfileCheckDeps): () => Promise<boolean> {
  let stuck = 0;
  return async () => {
    if (stuck > 0) return true;
    const deadline = AbortSignal.timeout(READ_DEADLINE_MS);
    const read = deps.runInTx((tx) => deps.agentStore.hasPrivateProfile(tx));
    try {
      return await abortable(read, deadline);
    } catch (error) {
      if (deadline.aborted) {
        stuck += 1;
        const settled = () => {
          stuck -= 1;
        };
        void read.then(settled, settled);
      }
      logger.warn(
        { err: loggableError(error) },
        "could not read whether a private profile exists; acting as if one does",
      );
      return true;
    }
  };
}
