import { logger } from "../logger.js";
import { finishesWithin } from "../util/finishes-within.js";

/** A named teardown step for {@link runTeardown}. */
export type TeardownStep = readonly [name: string, run: () => Promise<unknown>];

/** How long a step gets before the teardown moves on; the step keeps running. */
export const TEARDOWN_STEP_TIMEOUT_MS = 30_000;

/**
 * Runs every step in order, each whatever the ones before it did or whether
 * they finished within {@link TEARDOWN_STEP_TIMEOUT_MS}, logging each failure
 * and timeout, then throws one error naming every step that failed.
 */
export async function runTeardown(steps: ReadonlyArray<TeardownStep>): Promise<void> {
  const failures: string[] = [];
  for (const [name, run] of steps) {
    try {
      if (!(await finishesWithin(Promise.try(run), TEARDOWN_STEP_TIMEOUT_MS))) {
        logger.error({ step: name, ms: TEARDOWN_STEP_TIMEOUT_MS }, "teardown step timed out");
        failures.push(`${name} (timed out)`);
      }
    } catch (error) {
      logger.error({ err: error, step: name }, "teardown step failed");
      failures.push(name);
    }
  }
  if (failures.length > 0) throw new Error(`teardown failed: ${failures.join(", ")}`);
}
