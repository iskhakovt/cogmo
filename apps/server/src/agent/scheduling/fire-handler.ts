/**
 * Inngest handler for `agent/scheduled-task.fire`: one step runs the fire's
 * admission (`admit-scheduled-fire.ts`), which commits the inbound with its
 * owed `inbound/arrived`, and wakes the relay that publishes it. It sends no
 * event itself. Every delivery of one fire, duplicate, late or retried,
 * returns the verdict the first admission committed.
 */

import type { Inngest } from "inngest";
import { match } from "ts-pattern";
import { scheduledTaskFire } from "../../inngest/events.js";
import { logger } from "../../logger.js";
import type { OwedEventRelay } from "../../temporal/owed/relay.js";
import { type AdmitScheduledFireDeps, admitScheduledFire } from "./admit-scheduled-fire.js";

const log = logger.child({ component: "scheduling.fire-handler" });

export interface ScheduledTaskFireDeps extends AdmitScheduledFireDeps {
  /** Publishes the arrival a dispatch owes. */
  relay: Pick<OwedEventRelay, "wake">;
}

export function createScheduledTaskFireHandler(deps: ScheduledTaskFireDeps, inngest: Inngest) {
  return inngest.createFunction(
    {
      id: "scheduled-task-fire",
      // Three attempts; a thrown database error is retried, every verdict is final.
      retries: 2,
      // One admission per task at a time spares lock waits; the task's row lock carries correctness.
      concurrency: { limit: 1, key: "event.data.taskId" },
      triggers: [scheduledTaskFire],
    },
    async ({ event, step }) => {
      const { taskId, scheduledFor } = event.data;
      const verdict = await step.run("admit", async () => {
        const admitted = await admitScheduledFire(deps, { taskId, scheduledFor });
        if (admitted.kind === "dispatched") void deps.relay.wake();
        return admitted;
      });

      match(verdict)
        .with({ kind: "dispatched" }, ({ conversationId, inboundId }) =>
          log.info(
            { taskId, scheduledFor, conversationId, inboundId },
            "scheduled fire dispatched",
          ),
        )
        .with({ kind: "skipped" }, ({ reason }) =>
          log.warn({ taskId, scheduledFor, reason }, "scheduled fire skipped"),
        )
        .with({ kind: "not_found" }, () =>
          log.info({ taskId, scheduledFor }, "scheduled fire's task or fire is gone"),
        )
        .exhaustive();
      return verdict;
    },
  );
}
