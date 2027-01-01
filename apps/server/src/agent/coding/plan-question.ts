import { match } from "ts-pattern";
import {
  NOT_AUTHORIZED,
  type Question,
  type QuestionAnswerers,
  type QuestionOutcome,
  type WaitingQuestions,
} from "../question.js";
import { type ApprovePlanDeps, type ApprovePlanError, approvePlan } from "./approve-plan.js";
import {
  type CancelCodingTaskDeps,
  type DeclinePlanError,
  declinePlan,
} from "./cancel-coding-task.js";
import { parsePlanCallback, planQuestion } from "./plan-keyboard.js";
import type { CodingStore, CodingTaskRow } from "./store/index.js";
import { checkTaskOwner } from "./task-owner.js";

export type PlanQuestionDeps = ApprovePlanDeps & CancelCodingTaskDeps;

/** Who answers a plan's buttons, by either prefix. */
export function planQuestions(deps: PlanQuestionDeps): QuestionAnswerers {
  const answer = (code: string, userId: string) => answerPlan(deps, code, userId);
  return new Map([
    ["plan2", answer],
    ["plan", answer],
  ]);
}

/** The plans of a conversation's tasks that wait for approval, newest first. */
export function waitingPlans(deps: {
  codingStore: Pick<CodingStore, "listTasksForConversation">;
}): WaitingQuestions {
  return async (tx, conversationId) =>
    (await deps.codingStore.listTasksForConversation(tx, conversationId)).flatMap((task) => {
      const plan = waitingPlan(task);
      return plan === null ? [] : [planQuestion({ taskId: task.id, goal: task.goal }, plan)];
    });
}

/** The task's plan while it waits for the owner; null before and after. */
function waitingPlan(task: CodingTaskRow): string | null {
  return task.status === "awaiting_approval" && task.planApprovedAt === null ? task.plan : null;
}

/** What the message of a `plan:` button held of a plan; of a longer one it showed the end. */
const CUT_ABOVE = 3500;

/**
 * Revise ends the task as Cancel does and asks what to change: the agent
 * delegates again with the feedback, since a chat has no way to edit a plan.
 */
async function answerPlan(
  deps: PlanQuestionDeps,
  code: string,
  userId: string,
): Promise<QuestionOutcome | null> {
  const tap = parsePlanCallback(code);
  if (tap === null) return null;
  const { taskId } = tap;
  return match(tap.action)
    .with("approve", async (): Promise<QuestionOutcome> => {
      const asked = tap.whole ? null : await cutPlan(deps, { taskId, userId });
      if (asked !== null) {
        const text = "This plan was cut short here, so it wasn't approved. It follows in full.";
        return { toast: text, question: { kind: "ask", text, asked } };
      }
      return (await approvePlan(deps, { taskId, userId })).match(
        () => replacedBy("✅ Plan approved. Execution starting…", "Approved"),
        (error) => refused(taskId, error),
      );
    })
    .with("revise", async () =>
      (await declinePlan(deps, { taskId, userId, reason: "user_requested_revisions" })).match(
        (): QuestionOutcome => ({
          toast: "Revising",
          question: {
            kind: "replace",
            text: "✏️ Plan revised — see follow-up.",
            followUp:
              "Tell me what you'd like changed about the plan, and I'll re-delegate with your feedback.",
          },
        }),
        (error) => refused(taskId, error),
      ),
    )
    .with("cancel", async () =>
      (await declinePlan(deps, { taskId, userId, reason: "user_cancelled" })).match(
        () => replacedBy("❌ Plan cancelled.", "Cancelled"),
        (error) => refused(taskId, error),
      ),
    )
    .exhaustive();
}

/**
 * The plan to ask about again: one that waits for `userId`'s approval and was
 * too long for its message. Null leaves the answer to `approvePlan`.
 */
function cutPlan(
  deps: PlanQuestionDeps,
  { taskId, userId }: { taskId: string; userId: string },
): Promise<Question | null> {
  return deps.runInTx(async (tx) => {
    if ((await checkTaskOwner(tx, deps, { taskId, userId })).isErr()) return null;
    const task = await deps.codingStore.getTask(tx, taskId);
    const plan = task ? waitingPlan(task) : null;
    if (!task || plan === null || plan.length <= CUT_ABOVE) return null;
    return planQuestion({ taskId, goal: task.goal }, plan);
  });
}

function refused(taskId: string, error: ApprovePlanError | DeclinePlanError): QuestionOutcome {
  return match(error)
    .with({ kind: "not_owner" }, () => NOT_AUTHORIZED)
    .with({ kind: "no_owner" }, () => replacedBy("Operation not permitted."))
    .with({ kind: "not_found" }, () => replacedBy(`Task ${taskId.slice(0, 8)}… not found.`))
    .with({ kind: "already_approved" }, () =>
      replacedBy("This plan was already approved — execution is in progress."),
    )
    .with({ kind: "not_pending" }, ({ status }) =>
      replacedBy(`This plan can't be approved (status: ${status}).`),
    )
    .with({ kind: "not_waiting" }, ({ status }) =>
      replacedBy(`This plan isn't waiting for an answer (status: ${status}).`),
    )
    .with({ kind: "already_terminal" }, ({ status }) =>
      replacedBy(`Task already finished (status: ${status}).`),
    )
    .exhaustive();
}

/** The plan's message becomes `text`, and its buttons go. */
function replacedBy(text: string, toast?: string): QuestionOutcome {
  return { toast: toast ?? text, question: { kind: "replace", text } };
}
