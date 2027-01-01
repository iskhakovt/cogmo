import { UUID_PATTERN } from "../../util/uuid.js";
import type { Question, QuestionButton } from "../question.js";
import { previewGoal } from "./progress-format.js";

/**
 * The question a plan asks, and its buttons' codes. Their prefix says whether the message showed the plan
 * whole: `plan2:` did, and `plan:`, up to 4.1, cut a long one.
 */

export type PlanCallbackAction = "approve" | "revise" | "cancel";

/** What a task's owner is asked about its plan: all of it, then Approve, Revise or Cancel. */
export function planQuestion(
  { taskId, goal }: { taskId: string; goal: string },
  plan: string,
): Question {
  return { text: `The plan for "${previewGoal(goal)}":\n\n${plan}`, buttons: planButtons(taskId) };
}

function planButtons(taskId: string): QuestionButton[] {
  return [
    { label: "✅ Approve", code: encodePlanCallback(taskId, "approve") },
    { label: "✏️ Revise", code: encodePlanCallback(taskId, "revise") },
    { label: "❌ Cancel", code: encodePlanCallback(taskId, "cancel") },
  ];
}

function encodePlanCallback(taskId: string, action: PlanCallbackAction): string {
  // `plan2:` (6) + UUID (36) + `:` (1) + `approve` (7) = 50 bytes, of Telegram's 64.
  return `plan2:${taskId}:${action}`;
}

const PARSE_REGEX = new RegExp(`^(plan2?):(${UUID_PATTERN}):(approve|revise|cancel)$`);

export interface ParsedPlanCallback {
  taskId: string;
  action: PlanCallbackAction;
  /** Whether its message showed the plan whole, however long. */
  whole: boolean;
}

/** Returns null on malformed input — caller decides how to surface. */
export function parsePlanCallback(data: string): ParsedPlanCallback | null {
  const m = PARSE_REGEX.exec(data);
  if (!m) return null;
  return {
    taskId: m[2] as string,
    action: m[3] as PlanCallbackAction,
    whole: m[1] === "plan2",
  };
}
