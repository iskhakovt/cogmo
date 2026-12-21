/**
 * `direct-reply-sweep`: daily, `directReplySweepWorkflow`
 * (`reply-sweep.workflow.ts`) deletes the Direct feed entries past
 * `DIRECT_REPLY_RETENTION_DAYS` (`sweep-direct-replies.ts`).
 */

import { logger } from "../../logger.js";
import { defineFunction } from "../../temporal/flow/define.js";
import { heartbeating } from "../../temporal/heartbeat.js";
import {
  type DirectReplySweep,
  type SweepDirectRepliesDeps,
  sweepDirectReplies,
} from "./sweep-direct-replies.js";

const log = logger.child({ component: "transport.direct-reply-sweep" });

export const directReplySweepFunction = defineFunction({
  id: "direct-reply-sweep",
  workflowType: "directReplySweepWorkflow",
  cron: { schedule: "41 4 * * *", paused: false },
});

export interface DirectReplySweepActivities {
  sweepDirectReplies(): Promise<DirectReplySweep>;
}

export function createDirectReplySweepActivities(
  deps: SweepDirectRepliesDeps & { retentionDays: number },
): DirectReplySweepActivities {
  return {
    async sweepDirectReplies() {
      const sweep = await heartbeating((signal) =>
        sweepDirectReplies(deps, {
          now: new Date(),
          retentionMs: deps.retentionDays * 24 * 60 * 60 * 1000,
          signal,
        }),
      );
      // A run with failures still completes: the kept entries are the next run's.
      if (sweep.failed > 0) log.warn({ ...sweep }, "swept expired direct feed entries, some kept");
      else if (sweep.deleted > 0) log.info({ ...sweep }, "swept expired direct feed entries");
      return sweep;
    },
  };
}
