/**
 * The turn workflow's `turnControl` update (design/turn-workflow.md →
 * Controls): its request and the parse of its arguments, its answer, the
 * validator's rejections and decision, and a sender's transport failure.
 * Requests, answers and rejections hold actions, kinds and generations only.
 *
 * Workflow-safe: Zod, ts-pattern, the workflow SDK's `defineUpdate` and types
 * only, so the workflow bundle imports it.
 */

import { defineUpdate } from "@temporalio/workflow";
import { match, P } from "ts-pattern";
import { z } from "zod";
import { UUID_PATTERN } from "../../util/uuid.js";

/** `resume_now` for the paused generation it names, or `abandon`. */
export const TurnControlRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("resume_now"), generation: z.number().int().min(1) }).strict(),
  z.object({ action: z.literal("abandon") }).strict(),
]);
export type TurnControlRequest = z.infer<typeof TurnControlRequestSchema>;

/** The update's whole argument list: one request, and nothing else. */
const TurnControlArgsSchema = z.tuple([TurnControlRequestSchema]);

/** The request of an argument list inside the contract; null for any other list. */
export function parseTurnControlArgs(args: ReadonlyArray<unknown>): TurnControlRequest | null {
  const parsed = TurnControlArgsSchema.safeParse(args);
  return parsed.success ? parsed.data[0] : null;
}

/**
 * The update ids the senders mint, the only ones history may record: the
 * CLI's `randomUUID()`, and `resume-paused-turn`'s request id, the
 * `turn/resume.requested` event id `turn-resume-<turnId>-<generation>`.
 */
const TURN_CONTROL_UPDATE_ID_RE = new RegExp(
  `^(?:${UUID_PATTERN}|turn-resume-${UUID_PATTERN}-[1-9][0-9]*)$`,
);

/** Whether an update id is one a sender mints. */
export function isTurnControlUpdateId(id: string): boolean {
  return TURN_CONTROL_UPDATE_ID_RE.test(id);
}

/**
 * The failure type the validator refuses an argument list or an update id
 * outside the contract with. It is no `TurnControlRejection`: no sender sends
 * one, so a sender reads it as a bug.
 */
export const TURN_CONTROL_INVALID = "invalid_request";

/** What took an accepted request's place: `decide`'s other exit, or the turn's end. */
export const TURN_CONTROL_SUPERSEDED_BY = [
  "deadline",
  "interrupt",
  "abandon",
  "completed",
  "failed",
] as const;
export type TurnControlSupersededBy = (typeof TURN_CONTROL_SUPERSEDED_BY)[number];

/** How `decide` answers an accepted request. */
export type TurnControlAnswer =
  { kind: "resumed" } | { kind: "abandoned" } | { kind: "superseded"; by: TurnControlSupersededBy };

/**
 * Why the validator refused a request; the rejection's failure type.
 * `not_paused`: a `resume_now` outside `paused`. `stale_generation`: a
 * `resume_now` of another generation. `pending`: one of its kind is pending.
 * `phase`: an `abandon` in a phase that takes none, a `resume_now` of the
 * generation `pauseTurn` is pausing the turn at, or either action once the
 * run has stopped accepting controls.
 */
export const TURN_CONTROL_REJECTIONS = [
  "not_paused",
  "stale_generation",
  "pending",
  "phase",
] as const;
export type TurnControlRejection = (typeof TURN_CONTROL_REJECTIONS)[number];

export const turnControlUpdate = defineUpdate<TurnControlAnswer, [TurnControlRequest]>(
  "turnControl",
);

/** A send's transport failure: no answer by its deadline, or no server to reach. */
export const TurnControlUnreachableSchema = z.object({ kind: z.literal("unreachable") }).strict();
export type TurnControlUnreachable = z.infer<typeof TurnControlUnreachableSchema>;

/** The workflow's phase as the validator reads it: its kind, and a paused turn's generation. */
export type TurnControlPhase =
  | { kind: "paused"; generation: number }
  | {
      kind:
        | "admitting"
        | "preparing"
        | "model"
        | "tools"
        | "closing"
        | "interrupting"
        | "finishing"
        | "failing"
        | "done";
    };

/** What the validator decides from. */
export interface TurnControlState {
  phase: TurnControlPhase;
  /** Whether a request of each action is accepted and not yet answered. */
  pending: { resumeNow: boolean; abandon: boolean };
  /**
   * The generation `pauseTurn` is pausing the turn at while it runs, else
   * null: the database may hold the turn paused before the phase says so.
   */
  pausing: number | null;
  /** False once the run has answered its requests before a continue-as-new or its return. */
  accepting: boolean;
}

/** The validator's decision on a request: its rejection, or null to accept it. */
export function rejectTurnControl(
  state: TurnControlState,
  request: TurnControlRequest,
): TurnControlRejection | null {
  if (!state.accepting) return "phase";
  return match(request)
    .returnType<TurnControlRejection | null>()
    .with({ action: "resume_now" }, ({ generation }) =>
      match(state.phase)
        .returnType<TurnControlRejection | null>()
        .with({ kind: "paused" }, (paused) => {
          if (paused.generation !== generation) return "stale_generation";
          return state.pending.resumeNow ? "pending" : null;
        })
        .with({ kind: P.not("paused") }, () =>
          state.pausing === generation ? "phase" : "not_paused",
        )
        .exhaustive(),
    )
    .with({ action: "abandon" }, () =>
      match(state.phase.kind)
        .returnType<TurnControlRejection | null>()
        .with("admitting", "interrupting", "finishing", "failing", "done", () => "phase")
        .with("preparing", "model", "tools", "closing", "paused", () =>
          state.pending.abandon ? "pending" : null,
        )
        .exhaustive(),
    )
    .exhaustive();
}
