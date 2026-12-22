import type { Transactor } from "../../db/index.js";
import { loggableError } from "../../util/loggable-error.js";
import type {
  DirectReplyAppend,
  DirectReplyProbe,
  NewDirectReply,
  TransportStore,
} from "../store/index.js";

/**
 * What a Direct feed write may ask of the database
 * (design/transport/direct-ingress.md → Replies → Write). The write use cases
 * hold this and no transactor or store, so every statement they issue runs
 * here: each binds an entry's text or a client's address, which Drizzle's
 * error for a failed statement quotes in its message, stack and parameters,
 * and no log line or step failure may carry them. It is a sanitizing port over
 * the tx-first stores, not a store under store-pattern.md: it owns no table and
 * opens one transaction per statement.
 */
export interface DirectFeedStore {
  /** `appendDirectReply` in its own transaction. */
  append(entry: NewDirectReply): Promise<DirectReplyAppend>;
  /** `probeDirectReply` in its own transaction. */
  probe(params: {
    clientId: string;
    platformAddress: string;
    messageId: string;
    kind: "reply" | "voice";
  }): Promise<DirectReplyProbe>;
}

/**
 * The feed store over `transportStore`. A failed statement throws an error
 * that names only its failure: the class, SQLSTATE, constraint and frames
 * `loggableError` keeps.
 */
export function createDirectFeedStore(deps: {
  runInTx: Transactor;
  transportStore: Pick<TransportStore, "appendDirectReply" | "probeDirectReply">;
}): DirectFeedStore {
  async function sanitized<T>(statement: () => Promise<T>): Promise<T> {
    try {
      return await statement();
    } catch (error) {
      throw new Error("direct feed write failed", { cause: loggableError(error) });
    }
  }
  return {
    append: (entry) =>
      sanitized(() => deps.runInTx((tx) => deps.transportStore.appendDirectReply(tx, entry))),
    probe: (params) =>
      sanitized(() => deps.runInTx((tx) => deps.transportStore.probeDirectReply(tx, params))),
  };
}
