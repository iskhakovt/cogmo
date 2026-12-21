/**
 * One stage turn at a time per conversation, for `pipeline-stage-runner`
 * (stage turns on a run's conversation). The chat turn runs on the Temporal
 * turn lane (`agent/turn-functions.ts`), which this key does not see, so a
 * chat turn and a stage turn can overlap in one conversation. `scope: "env"`
 * and the namespaced key keep the queue apart from every other env-scoped
 * limit.
 *
 * Functions share the queue only through an identical key expression: one
 * that evaluates to the same value (a `has()` fallback, a split string) gets a
 * queue of its own. Use this object, never a copy of the key.
 *
 * Inngest counts executing steps, not runs, and orders them best-effort by run
 * age. A run parked in `step.sleep` or `step.waitForEvent` frees the slot;
 * once woken, it lets a younger run already in flight finish first. A step
 * retried after an error is the exception: the retry can run between two of a
 * younger run's steps, and the rest of its run queues behind.
 */
export const conversationTurnConcurrency = {
  limit: 1,
  key: `"conversation-turn:" + event.data.conversationId`,
  scope: "env",
} as const;
