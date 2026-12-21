import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { buildPlanKeyboard, type PlanInlineKeyboardMarkup } from "./plan-keyboard.js";
import {
  describeToolCall,
  describeToolResult,
  formatProgressMessage,
  type ProgressFormatInput,
  type ProgressPhase,
} from "./progress-format.js";
import type { CodingProgressSnapshot } from "./progress-snapshot.js";
import type { CodingStreamingRegistry } from "./streaming-registry.js";

const log = logger.child({ component: "coding.progress-subscriber" });

/**
 * Minimal Telegram bot surface the subscriber needs. Typed locally so
 * tests can stub it without pulling in grammY's full Bot type.
 */
export interface ProgressBot {
  sendMessage(
    chatId: number,
    text: string,
    options?: { reply_markup?: PlanInlineKeyboardMarkup },
  ): Promise<{ message_id: number }>;
  editMessageText(
    chatId: number,
    messageId: number,
    text: string,
    options?: { reply_markup?: PlanInlineKeyboardMarkup },
  ): Promise<unknown>;
}

export interface SubscriberArgs {
  taskId: string;
  chatId: number;
  /** The task as its row stands, read after the subscription; null when the task is gone. */
  snapshot: () => Promise<CodingProgressSnapshot | null>;
  bot: ProgressBot;
  registry: Pick<CodingStreamingRegistry, "subscribe">;
  /** ms between throttled in-place edits during streaming. */
  editIntervalMs?: number;
}

/**
 * Per-task subscriber that owns one Telegram message: post once, edit in
 * place as plan + execute events arrive, attach the inline keyboard when
 * the plan finalises, render the final state on complete / fail. It lives
 * as long as the task's stream in the registry, which ends it.
 *
 * It subscribes first, then renders the row's snapshot, and holds the events
 * that arrive meanwhile until the snapshot is in. So a subscriber that starts
 * after the plan finalized still shows the plan and its keyboard.
 *
 * Single-process by design — a process restart loses the in-memory
 * subscriber; the run's writes stay on the row.
 */
export function startCodingProgressSubscriber(args: SubscriberArgs): void {
  const { taskId, chatId, bot, registry } = args;
  const editIntervalMs = args.editIntervalMs ?? 500;

  const state: ProgressFormatInput = { goal: "", phase: "planning", body: "" };
  let messageId: number | null = null;
  // Sentinel — the first event sees an effectively infinite gap and
  // always passes the throttle, so no `messageId === null` bypass is
  // needed in `maybeEdit`.
  let lastEditAt = Number.NEGATIVE_INFINITY;
  // Serialize bot calls so concurrent in-flight edits can't race the
  // sendMessage that creates the initial message id.
  let pending: Promise<void> = Promise.resolve();

  async function postOrEdit(replyMarkup?: PlanInlineKeyboardMarkup): Promise<void> {
    // Update synchronously before awaiting the bot call. The registry
    // doesn't await listener promises, so handlers for back-to-back events
    // interleave; the next handler's throttle check must see this bump or
    // it reads a stale timestamp and queues a redundant edit.
    lastEditAt = Date.now();
    const text = formatProgressMessage(state);
    const opts = replyMarkup ? { reply_markup: replyMarkup } : undefined;
    pending = pending.then(async () => {
      try {
        if (messageId === null) {
          const sent = await bot.sendMessage(chatId, text, opts);
          messageId = sent.message_id;
        } else {
          await bot.editMessageText(chatId, messageId, text, opts);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "";
        // Telegram returns 400 on no-op edits; benign.
        if (msg.includes("message is not modified")) return;
        log.warn({ err, taskId, chatId }, "telegram: progress edit failed");
      }
    });
    await pending;
  }

  async function maybeEdit(): Promise<void> {
    const now = Date.now();
    if (now - lastEditAt < editIntervalMs) return;
    await postOrEdit();
  }

  /** Renders what the row already holds: a plan, a failure, a Cancel. */
  async function applySnapshot(snapshot: CodingProgressSnapshot | null): Promise<void> {
    if (snapshot === null) return;
    state.goal = snapshot.goal;
    await match(snapshot)
      .with({ status: "awaiting_approval", plan: P.string }, ({ plan, planApproved }) => {
        state.phase = "awaiting_approval";
        state.body = plan;
        return postOrEdit(planApproved ? undefined : buildPlanKeyboard(taskId));
      })
      .with({ status: "failed" }, ({ failure }) => {
        state.phase = "failed";
        if (failure !== null) state.failureReason = failure;
        return postOrEdit();
      })
      .with({ status: "cancelled" }, () => {
        state.phase = "cancelled";
        return postOrEdit();
      })
      // Nothing stored to show yet, or a phase the stream's events render.
      .with(
        { status: "awaiting_approval" },
        {
          status: P.union(
            "queued",
            "planning",
            "executing",
            "pending_verify",
            "verifying",
            "pending_fix",
            "pushed",
            "pr_open",
          ),
        },
        () => undefined,
      )
      .exhaustive();
  }

  registry.subscribe(taskId, async (event) => {
    await snapshotApplied;
    await match(event)
      .with({ kind: "text" }, (e) => {
        state.body += e.delta;
        return maybeEdit();
      })
      .with({ kind: "tool_call" }, (e) => {
        state.lastActivity = describeToolCall(e.tool);
        return maybeEdit();
      })
      .with({ kind: "tool_result" }, (e) => {
        state.lastActivity = describeToolResult(e.tool, e.ok, e.summary);
        return maybeEdit();
      })
      .with({ kind: "plan_finalized" }, (e) => {
        state.phase = "awaiting_approval";
        state.body = e.plan;
        // Force a post (bypass throttle) so the final plan body lands
        // before execute_started arrives. The approve/revise/cancel
        // keyboard is suppressed when the plan orchestrator is about to
        // auto-approve — those buttons would be misleading (Approve is
        // a no-op against an already-approved plan, and a stray Cancel
        // tap mid-execute is action-at-a-distance).
        return postOrEdit(e.autoApproved ? undefined : buildPlanKeyboard(taskId));
      })
      .with({ kind: "execute_started" }, () => {
        state.phase = "executing";
        // Reset body — execute narration starts from scratch; the plan
        // text is kept in the DB and on prior message edits in scrollback.
        state.body = "";
        delete state.lastActivity;
        return postOrEdit();
      })
      .with({ kind: "execute_complete" }, (e) => {
        state.phase = setPhase(e.ok, "pending_verify", "failed");
        delete state.lastActivity;
        if (e.tokens) state.tokens = e.tokens;
        return postOrEdit();
      })
      .with({ kind: "failed" }, (e) => {
        state.phase = "failed";
        state.failureReason = e.reason;
        return postOrEdit();
      })
      .exhaustive();
  });
  // After the subscription, so no event between the read and the subscribe is lost.
  const snapshotApplied = args
    .snapshot()
    .then(applySnapshot)
    .catch((err: unknown) => {
      log.warn({ err, taskId, chatId }, "coding progress snapshot failed");
    });
}

function setPhase(ok: boolean, ifTrue: ProgressPhase, ifFalse: ProgressPhase): ProgressPhase {
  return ok ? ifTrue : ifFalse;
}
