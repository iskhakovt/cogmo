import type { Transactor } from "../../db/index.js";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { AgentStore } from "../store/index.js";

export interface PrivateProfileCheckDeps {
  runInTx: Transactor;
  agentStore: Pick<AgentStore, "hasPrivateProfile">;
}

/**
 * Whether the installation has a private profile, for what one closes in
 * every profile (design/agents.md → Private Profiles). It never rejects: a
 * read that fails answers yes. A mark set by another process shows at the
 * next call, and a yes the database gave is kept, since a mark is permanent.
 */
export function createPrivateProfileCheck(deps: PrivateProfileCheckDeps): () => Promise<boolean> {
  let found = false;
  return async () => {
    if (found) return true;
    try {
      found = await deps.runInTx((tx) => deps.agentStore.hasPrivateProfile(tx));
      return found;
    } catch (error) {
      logger.warn(
        { err: loggableError(error) },
        "could not read whether a private profile exists; acting as if one does",
      );
      return true;
    }
  };
}
