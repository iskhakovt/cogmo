/**
 * The activities of the daily clean-up of ended tasks' clones
 * (`coding-leftovers`): find the due ones, settle one, and tell the owner.
 * With no coding sandbox there is nothing to inspect a clone in, so none is due.
 */

import { heartbeating } from "../../temporal/heartbeat.js";
import {
  type CleanCodingLeftoverDeps,
  cleanCodingLeftover,
  LEFTOVER_RETENTION_MS,
  type LeftoverOutcome,
} from "./clean-coding-leftover.js";
import { type TellCodingLeftoversDeps, tellCodingLeftovers } from "./tell-coding-leftovers.js";

export interface CodingLeftoverActivities {
  listDueCodingLeftovers(args: { limit: number }): Promise<ReadonlyArray<string>>;
  cleanCodingLeftover(args: { taskId: string }): Promise<LeftoverOutcome>;
  tellCodingLeftovers(): Promise<number>;
}

export interface CodingLeftoverActivityDeps {
  /** Null with no coding sandbox. */
  clean: CleanCodingLeftoverDeps | null;
  tell: TellCodingLeftoversDeps;
}

export function createCodingLeftoverActivities(
  deps: CodingLeftoverActivityDeps,
): CodingLeftoverActivities {
  const { clean, tell } = deps;
  return {
    listDueCodingLeftovers: async ({ limit }) => {
      if (clean === null) return [];
      const now = new Date();
      const endedBy = new Date(now.getTime() - LEFTOVER_RETENTION_MS);
      return clean.runInTx(async (tx) => {
        await clean.leftovers.openForEndedTasks(tx, now);
        return clean.leftovers.listWaiting(tx, { endedBy, limit });
      });
    },
    cleanCodingLeftover: async ({ taskId }) =>
      clean === null
        ? "unknown"
        : heartbeating((signal) => cleanCodingLeftover(clean, { taskId, now: new Date() }, signal)),
    tellCodingLeftovers: () => tellCodingLeftovers(tell, { now: new Date() }),
  };
}
