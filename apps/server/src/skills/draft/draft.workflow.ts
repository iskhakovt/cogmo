/**
 * `skill-draft`'s run: one skill draft driven from its row for as long as it
 * is open (design/skill-drafts.md → The workflow). Each pass reads the row and
 * does what its status owes; the owner's moves and the hourly sweep wake it.
 */

import {
  allHandlersFinished,
  condition,
  continueAsNew,
  log,
  proxyActivities,
  setHandler,
  workflowInfo,
} from "@temporalio/workflow";
import { match } from "ts-pattern";
import { rethrowUnlessActivityFailure } from "../../temporal/activity-failure.js";
import { wakeSignal } from "../../temporal/flow/messages.js";
import type { SkillDraftAt } from "../store/drafts.js";
import type { SkillDraftActivities } from "./draft-activities.js";

const { readDraft, settleDraftTask, settleDraftDeploy, parkDraft } =
  proxyActivities<SkillDraftActivities>({
    startToCloseTimeout: "30s",
    retry: { maximumAttempts: 10, maximumInterval: "30s" },
  });

/** One attempt: a second could post the card twice. */
const { postDraftCard } = proxyActivities<SkillDraftActivities>({
  startToCloseTimeout: "1m",
  retry: { maximumAttempts: 1 },
});

const { startDraftTask } = proxyActivities<SkillDraftActivities>({
  startToCloseTimeout: "2m",
  heartbeatTimeout: "30s",
  retry: { maximumAttempts: 5 },
});

const { registerDraft } = proxyActivities<SkillDraftActivities>({
  startToCloseTimeout: "10m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 2 },
});

const { finishDraft } = proxyActivities<SkillDraftActivities>({
  startToCloseTimeout: "5m",
  heartbeatTimeout: "1m",
  retry: { maximumAttempts: 3, initialInterval: "10s" },
});

/** What a pass leaves to wait for. */
type Next =
  /** The row moved, or may have: read it again. */
  | { kind: "again" }
  | { kind: "wait_for_wake" }
  /** A wake, or that long. */
  | { kind: "wait"; upTo: "2m" | "5m" | "10m" }
  | { kind: "ended" };

const AGAIN: Next = { kind: "again" };

export async function skillDraftWorkflow(draftId: string): Promise<void> {
  let woken = false;
  setHandler(wakeSignal, () => {
    woken = true;
  });
  for (;;) {
    if (workflowInfo().continueAsNewSuggested) {
      await condition(allHandlersFinished);
      return continueAsNew<typeof skillDraftWorkflow>(draftId);
    }
    // Before the read, so a wake during the pass causes another.
    woken = false;
    const next = await pass(draftId);
    const ended = await match(next)
      .returnType<Promise<boolean>>()
      .with({ kind: "again" }, async () => false)
      .with({ kind: "wait_for_wake" }, async () => {
        await condition(() => woken);
        return false;
      })
      .with({ kind: "wait" }, async ({ upTo }) => {
        await condition(() => woken, upTo);
        return false;
      })
      .with({ kind: "ended" }, async () => {
        await condition(allHandlersFinished);
        return true;
      })
      .exhaustive();
    if (ended) return;
  }
}

/** Read the draft and do what its status owes. A read that keeps failing is tried again later. */
async function pass(draftId: string): Promise<Next> {
  const view = await orOnFailure("readDraft", () => readDraft(draftId), null);
  if (view === null) return { kind: "wait", upTo: "5m" };
  return match(view)
    .returnType<Promise<Next>>()
    .with({ kind: "deciding" }, ({ cardOwed }) => awaitOwner(draftId, cardOwed))
    .with({ kind: "awaiting_approval" }, async ({ cardOwed }) =>
      match(await orOnFailure("settleDraftDeploy", () => settleDraftDeploy(draftId), "failed"))
        .returnType<Promise<Next> | Next>()
        .with("moved", "stale", () => AGAIN)
        .with("pending", () => awaitOwner(draftId, cardOwed))
        .with("failed", () => ({ kind: "wait", upTo: "5m" }))
        .exhaustive(),
    )
    .with({ kind: "unstarted" }, async ({ at }) =>
      match(await orOnFailure("startDraftTask", () => startDraftTask(draftId), "failed"))
        .returnType<Promise<Next> | Next>()
        .with("started", "parked", "stale", () => AGAIN)
        .with("busy", () => ({ kind: "wait", upTo: "5m" }))
        .with("failed", () => stop(at))
        .exhaustive(),
    )
    .with({ kind: "writing" }, async ({ at }) =>
      match(await orOnFailure("settleDraftTask", () => settleDraftTask(draftId), "failed"))
        .returnType<Promise<Next> | Next>()
        .with("moved", "stale", () => AGAIN)
        .with("running", () => ({ kind: "wait", upTo: "2m" }))
        .with("failed", () => stop(at))
        .exhaustive(),
    )
    .with({ kind: "registering" }, async ({ at }) =>
      match(await orOnFailure("registerDraft", () => registerDraft(draftId), "failed"))
        .returnType<Promise<Next> | Next>()
        .with("filed", "parked", "stale", () => AGAIN)
        .with("failed", () => stop(at))
        .exhaustive(),
    )
    .with({ kind: "ended" }, async () => {
      // A PR may stay open; the draft itself is done.
      await orOnFailure("finishDraft", () => finishDraft(draftId), null);
      return { kind: "ended" };
    })
    .with({ kind: "gone" }, async () => ({ kind: "ended" }))
    .exhaustive();
}

/** Post the card the draft owes, then wait for its owner; an unposted one is tried again. */
async function awaitOwner(draftId: string, cardOwed: boolean): Promise<Next> {
  const posted = cardOwed
    ? await orOnFailure("postDraftCard", () => postDraftCard(draftId), "post_failed")
    : "posted";
  return match(posted)
    .returnType<Next>()
    .with("posted", () => ({ kind: "wait_for_wake" }))
    .with("moved", () => AGAIN)
    .with("not_owed", "post_failed", () => ({ kind: "wait", upTo: "10m" }))
    .exhaustive();
}

/** Stop the draft at a stage that is out of attempts. */
async function stop(at: SkillDraftAt): Promise<Next> {
  const parked = await orOnFailure("parkDraft", () => parkDraft(at), null);
  return parked === null ? { kind: "wait", upTo: "5m" } : AGAIN;
}

/** The activity's result, or `failed` once it is out of attempts, with a log line. */
async function orOnFailure<T, const F>(
  activity: string,
  run: () => Promise<T>,
  failed: F,
): Promise<T | F> {
  try {
    return await run();
  } catch (error) {
    rethrowUnlessActivityFailure(error);
    log.error("a skill draft's activity failed", { activity });
    return failed;
  }
}
