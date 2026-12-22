import { logger } from "../logger.js";

/**
 * Name the `INNGEST_*` variables still set, which nothing reads
 * (design/orchestration-temporal.md → Leftover `INNGEST_*` settings): one
 * warning, never a value. The boot calls it once the cutover is `done`, since
 * going back needs them until then.
 */
export function warnLeftoverInngestSettings(env: NodeJS.ProcessEnv): void {
  const settings = Object.entries(env)
    .filter(([name, value]) => name.startsWith("INNGEST_") && value !== undefined && value !== "")
    .map(([name]) => name)
    .sort();
  if (settings.length === 0) return;
  logger.warn({ settings }, "INNGEST_* settings are ignored; remove them when Inngest is retired");
}
