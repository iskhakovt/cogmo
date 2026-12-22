import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
import type { RegisterEgressDeps } from "./register-egress-down.js";

const log = logger.child({ component: "skills.egress" });

/**
 * Either live phase → `done`, after which the session's credentials are
 * refused. A failed write is logged: they expire by themselves, and the
 * register's outcome stands.
 */
export async function endRegisterSession(
  deps: Pick<RegisterEgressDeps, "runInTx" | "store">,
  registerSessionId: string,
): Promise<void> {
  try {
    const ended = await deps.runInTx((tx) => deps.store.endRegisterSession(tx, registerSessionId));
    // No row at a live phase: its credentials are refused already, which is all this is for.
    if (!ended) log.debug({ registerSessionId }, "a register's egress session had already ended");
  } catch (e) {
    log.warn(
      { registerSessionId, err: loggableError(e) },
      "a register's egress session was not ended; its credential lasts until it expires",
    );
  }
}
