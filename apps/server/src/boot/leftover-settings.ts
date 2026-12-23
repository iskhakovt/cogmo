import { logger } from "../logger.js";

/**
 * Name the settings still set that nothing reads, never a value: one warning
 * for the `INNGEST_*` variables and one for `TEMPORAL_TASK_QUEUE`
 * (design/orchestration-temporal.md → Leftover settings). The boot calls it
 * once the cutover is `done`, since going back needs `INNGEST_*` until then.
 */
export function warnLeftoverSettings(env: NodeJS.ProcessEnv): void {
  const set = Object.entries(env)
    .filter(([, value]) => value !== undefined && value !== "")
    .map(([name]) => name);
  const settings = set.filter((name) => name.startsWith("INNGEST_")).sort();
  if (settings.length > 0) {
    logger.warn(
      { settings },
      "INNGEST_* settings are ignored; remove them when Inngest is retired",
    );
  }
  if (set.includes("TEMPORAL_TASK_QUEUE")) {
    logger.warn("TEMPORAL_TASK_QUEUE is ignored, since the task queue's name is fixed; remove it");
  }
}
