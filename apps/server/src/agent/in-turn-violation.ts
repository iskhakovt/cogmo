import type { Logger } from "pino";
import { promptPrefixViolations } from "../metrics.js";
import type { LoopRequests } from "./transcript-head.js";

/**
 * Count and log a turn's in-turn head check failure, if it had one. Its
 * callers count once, in the attempt that wrote the turn's rows and heads.
 */
export function reportInTurnViolation(
  requests: Pick<LoopRequests, "violatedAt">,
  site: "iteration" | "stage",
  log: Logger,
): void {
  if (requests.violatedAt === null) return;
  promptPrefixViolations.add(1, { site });
  log.warn(
    { site, iteration: requests.violatedAt },
    "a replay rebuilt a request other than the one its iteration sent; heads stored as diverged",
  );
}
