/**
 * An entity workflow as a domain writes one (design/orchestration-temporal.md
 * → Entity workflow): it reads its row on every wake, and ends on a terminal
 * one.
 */

import {
  allHandlersFinished,
  condition,
  continueAsNew,
  proxyActivities,
  setHandler,
} from "@temporalio/workflow";
import { match } from "ts-pattern";
import { wakeSignal } from "../flow/messages.js";

/** What a pass finds in the row: nothing to do yet, a reason to continue as new, or the end. */
export type EntityRow = "open" | "rolling" | "terminal";

export interface EntityActivities {
  readEntityRow(key: string): Promise<EntityRow>;
}

const { readEntityRow } = proxyActivities<EntityActivities>({
  startToCloseTimeout: "10s",
  retry: { maximumAttempts: 3 },
});

export async function testEntityWorkflow(key: string): Promise<void> {
  let woken = false;
  setHandler(wakeSignal, () => {
    woken = true;
  });
  for (;;) {
    woken = false;
    const ended = await match(await readEntityRow(key))
      .with("open", async () => {
        await condition(() => woken);
        return false;
      })
      .with("rolling", async () => {
        await condition(allHandlersFinished);
        return continueAsNew<typeof testEntityWorkflow>(key);
      })
      .with("terminal", async () => {
        await condition(allHandlersFinished);
        return true;
      })
      .exhaustive();
    if (ended) return;
  }
}
