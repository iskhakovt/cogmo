import type { TemporalConnection } from "./client.js";

/** What a namespace holds, by count. */
export interface NamespaceContents {
  /** Workflows, closed ones included, without the Schedules' own. */
  workflows: number;
  schedules: number;
}

/**
 * Count what the namespace holds, from its visibility store. Two reads: an
 * unfiltered count leaves the Schedules' own workflows out. Visibility lags,
 * so a workflow started seconds before may be missing.
 */
export async function readNamespaceContents(
  { client }: Pick<TemporalConnection, "client">,
  deadlineMs: number,
): Promise<NamespaceContents> {
  return client.withDeadline(Date.now() + deadlineMs, async () => {
    const { count: workflows } = await client.workflow.count();
    let schedules = 0;
    for await (const _schedule of client.schedule.list()) schedules++;
    return { workflows, schedules };
  });
}
