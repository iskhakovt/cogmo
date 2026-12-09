import { logger } from "../logger.js";

/** A named teardown step for {@link runTeardown}. */
export type TeardownStep = readonly [name: string, run: () => Promise<unknown>];

/**
 * Runs every step in order, each whatever the ones before it did, logging
 * each failure, then throws one error naming every step that failed.
 */
export async function runTeardown(steps: ReadonlyArray<TeardownStep>): Promise<void> {
  const failures: string[] = [];
  for (const [name, run] of steps) {
    try {
      await run();
    } catch (error) {
      logger.error({ err: error, step: name }, "teardown step failed");
      failures.push(name);
    }
  }
  if (failures.length > 0) throw new Error(`teardown failed: ${failures.join(", ")}`);
}
