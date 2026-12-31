import { match, P } from "ts-pattern";
import { logger } from "../../logger.js";
import { loggableError } from "../../util/loggable-error.js";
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

  const state: ProgressFormatInput = { goal: "", phase: "planning", body: "", checked: null };
  // The plan shows once, from the snapshot or the notice; a keyboard only
  // while the row's gate is open.
  const plan = { shown: false, approved: false };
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
        log.warn({ err: loggableError(err), taskId, chatId }, "telegram: progress edit failed");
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
    state.checked = snapshot.checked;
    plan.approved = snapshot.planApproved;
    await match(snapshot)
      .with({ status: "awaiting_approval", plan: P.string }, ({ plan: body }) =>
        showPlan(body, false),
      )
      .with({ status: "failed" }, ({ failure }) => {
        state.phase = "failed";
        if (failure !== null) state.failureReason = failure;
        return postOrEdit();
      })
      .with({ status: "cancelled" }, () => {
        state.phase = "cancelled";
        return postOrEdit();
      })
      // Past the plan: a late plan notice shows nothing.
      .with({ status: "executing" }, () => {
        state.phase = "executing";
      })
      .with(
        { status: P.union("pending_verify", "verifying", "pending_fix", "pushed", "pr_open") },
        () => {
          state.phase = "pending_verify";
        },
      )
      // Nothing stored to show yet.
      .with({ status: P.union("awaiting_approval", "queued", "planning") }, () => undefined)
      .exhaustive();
  }

  /** The plan with its keyboard, unless the gate is closed or the plan already showed. */
  function showPlan(body: string, autoApproved: boolean): Promise<void> {
    const open = match(state.phase)
      .with("planning", "awaiting_approval", () => !plan.shown)
      .with("executing", "pending_verify", "failed", "cancelled", () => false)
      .exhaustive();
    if (!open) return Promise.resolve();
    plan.shown = true;
    state.phase = "awaiting_approval";
    state.body = body;
    const keyboard = autoApproved || plan.approved ? undefined : buildPlanKeyboard(taskId);
    return postOrEdit(keyboard);
  }

  // Read after the subscription (a microtask later), so no event between the
  // read and the subscribe is lost.
  const snapshotApplied = Promise.resolve()
    .then(() => args.snapshot())
    .then(applySnapshot)
    .catch((err: unknown) => {
      log.warn({ err: loggableError(err), taskId, chatId }, "coding progress snapshot failed");
    });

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
      // Forced past the throttle. No keyboard on an approved plan: Approve
      // would be a no-op, and a Cancel mid-execute action at a distance.
      .with({ kind: "plan_finalized" }, (e) => showPlan(e.plan, e.autoApproved === true))
      .with({ kind: "execute_started" }, () => {
        state.phase = "executing";
        // Reset body — execute narration starts from scratch; the plan
        // text is kept in the DB and on prior message edits in scrollback.
        state.body = "";
        delete state.lastActivity;
        return postOrEdit();
      })
      .with({ kind: "execute_complete" }, async (e) => {
        state.phase = setPhase(e.ok, "pending_verify", "failed");
        delete state.lastActivity;
        if (e.tokens) state.tokens = e.tokens;
        // The repo's check may have changed since the task began.
        const now = await args.snapshot().catch(() => null);
        state.checked = now?.checked ?? null;
        return postOrEdit();
      })
      .with({ kind: "failed" }, (e) => {
        state.phase = "failed";
        state.failureReason = e.reason;
        return postOrEdit();
      })
      .exhaustive();
  });
}

function setPhase(ok: boolean, ifTrue: ProgressPhase, ifFalse: ProgressPhase): ProgressPhase {
  return ok ? ifTrue : ifFalse;
}
