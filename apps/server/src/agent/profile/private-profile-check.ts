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
 * every profile (design/agents.md → Private Profiles). It answers from a read
 * started after the call, so a mark another process sets, or the last private
 * profile's deletion, shows at the next one. One read runs at a time, and
 * calls that come meanwhile share the one after it: a batch of file calls
 * takes one connection of the pool, a stuck database included. It never
 * rejects: a read that fails, or isn't done within {@link READ_DEADLINE_MS}
 * of the call, answers yes, and so does every call at once while the running
 * read is past that deadline.
 */
export function createPrivateProfileCheck(deps: PrivateProfileCheckDeps): () => Promise<boolean> {
  let running: Promise<unknown> | null = null;
  let next: Promise<boolean> | null = null;
  let overdue = false;

  const start = (): Promise<boolean> => {
    const read = deps.runInTx((tx) => deps.agentStore.hasPrivateProfile(tx));
    const timer = setTimeout(() => {
      overdue = true;
    }, READ_DEADLINE_MS).unref();
    const settled = () => {
      clearTimeout(timer);
      overdue = false;
      running = null;
    };
    running = read.then(settled, settled);
    return read;
  };

  const freshRead = (): Promise<boolean> => {
    if (next !== null) return next;
    if (running === null) return start();
    next = running.then(() => {
      next = null;
      return start();
    });
    return next;
  };

  return async () => {
    if (overdue) return true;
    try {
      return await abortable(freshRead(), AbortSignal.timeout(READ_DEADLINE_MS));
    } catch (error) {
      logger.warn(
        { err: loggableError(error) },
        "could not read whether a private profile exists; acting as if one does",
      );
      return true;
    }
  };
}
