import { logger } from "../../logger.js";
import type { refusedOf } from "../../temporal/store/index.js";

/**
 * Log the events a step owes and an operator has yet to settle, by their ids,
 * which `cogmo events owed retry` takes. A step doesn't count them as re-armed.
 */
export function reportRefused(step: string, refused: ReturnType<typeof refusedOf>): void {
  if (refused.length > 0) logger.error({ step, refused }, "cutover: owed events refused");
}
