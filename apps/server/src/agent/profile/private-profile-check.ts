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
 * takes longer than {@link READ_DEADLINE_MS}, answers yes.
 */
export function createPrivateProfileCheck(deps: PrivateProfileCheckDeps): () => Promise<boolean> {
  return async () => {
    try {
      return await abortable(
        deps.runInTx((tx) => deps.agentStore.hasPrivateProfile(tx)),
        AbortSignal.timeout(READ_DEADLINE_MS),
      );
    } catch (error) {
      logger.warn(
        { err: loggableError(error) },
        "could not read whether a private profile exists; acting as if one does",
      );
      return true;
    }
  };
}
